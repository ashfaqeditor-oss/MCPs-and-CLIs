import { UserError } from "../errors.ts";
import { cleanMime, safeName, sniff } from "../filetypes.ts";
import type { GenerateJob, Item, JobInput } from "../library.ts";
import { deleteMedia, loadMedia, type MediaFile, readLimited, saveMedia } from "../media.ts";
import { type JobTools, OutOfTime } from "../worker.ts";
import {
  type ContentPart,
  createInteraction,
  downloadFile,
  getInteraction,
  GoogleError,
  type Interaction,
  isBusy,
  isUnexplained,
  isWorking,
  readFailure,
  readOutput,
  uploadFile,
} from "./gemini.ts";

const MB = 1024 * 1024;
/** Google takes up to 20 MB of files inside a request. Above this they go through its Files API. */
const INLINE_BYTES = 12 * MB;
const LARGEST_RESULT = 400 * MB;
/** Waits before trying again when Google is busy. */
export const BUSY_WAITS = [5_000, 15_000, 30_000, 60_000];

interface Result {
  files: MediaFile[];
  text: string;
  googleId?: string;
}

export async function generate(item: Item, job: GenerateJob, tools: JobTools): Promise<Partial<Item>> {
  let media: Promise<ContentPart[]> | undefined;
  const attach = () => (media ??= attachAll(tools.key, job.inputs));

  const results = await Promise.allSettled(job.runs.map((_, index) => oneRun(item, job, index, attach, tools)));
  const good = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const bad = results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));
  if (bad.some((reason) => reason instanceof OutOfTime) || good.length === 0) {
    await Promise.all(good.flatMap(({ files }) => files.map(deleteMedia)));
    throw bad[0];
  }

  const text = [...new Set(good.map((result) => result.text).filter(Boolean))].join("\n\n");
  const missed = bad[0] instanceof UserError ? bad[0].message : "one request failed";
  return {
    files: good.flatMap(({ files }) => files),
    text: [text, bad.length && `${bad.length} of ${results.length} could not be made: ${missed}`].filter(Boolean).join("\n\n") || undefined,
    googleId: good.length === 1 ? good[0]!.googleId : undefined,
  };
}

async function oneRun(
  item: Item,
  job: GenerateJob,
  index: number,
  attach: () => Promise<ContentPart[]>,
  tools: JobTools,
): Promise<Result> {
  const run = job.runs[index]!;
  const note = (change: Partial<typeof run>) =>
    tools.save((current) => {
      if (current.job?.type !== "generate") return null;
      const runs = current.job.runs.map((entry, i) => (i === index ? { ...entry, ...change } : entry));
      return { ...current, job: { ...current.job, runs } };
    });

  let interaction: Interaction;
  const order = async () => {
    // Recorded before it goes out: if this worker stops halfway, nobody can tell whether Google got it.
    const started = await send(job, await attach(), tools, () => note({ sentAt: Date.now(), googleId: undefined }));
    await note({ googleId: started.id });
    return started;
  };

  if (run.googleId) {
    interaction = { id: run.googleId, status: "in_progress" };
  } else if (run.sentAt) {
    throw new UserError(
      "The connection to Google broke while this was being made.",
      "Google may have charged for it, so it wasn't sent a second time. Ask again to make a new one.",
    );
  } else {
    interaction = await order();
  }

  for (let busy = 0; ; busy++) {
    for (let wait = 2_000; isWorking(interaction); wait = Math.min(wait + 500, 6_000)) {
      await tools.pause(wait);
      interaction = await poll(tools.key, interaction);
    }
    const failure = interaction.status === "failed" ? readFailure(interaction) : undefined;
    if (!failure || !isBusy(failure) || busy === BUSY_WAITS.length) return collect(item, interaction, tools.key);
    // In the background, Google accepts a job first and can turn out to be too busy for it later.
    await tools.pause(BUSY_WAITS[busy]!);
    interaction = await order();
  }
}

/** Asks Google to start. Sends again only after Google has refused the request, so nothing is charged twice. */
async function send(job: GenerateJob, files: ContentPart[], tools: JobTools, beforeSending: () => Promise<unknown>): Promise<Interaction> {
  let background = true;
  let previous = job.continues?.googleId;
  let media = files;
  let busy = 0;
  for (;;) {
    await beforeSending();
    try {
      const body = {
        ...job.body,
        input: [...media, ...job.body.input],
        ...(previous && { previous_interaction_id: previous }),
        ...(background && { background }),
      };
      return await createInteraction(tools.key, body, background ? 120_000 : tools.timeLeft());
    } catch (error) {
      if (!(error instanceof GoogleError)) throw error;
      if (isBusy(error) && busy < BUSY_WAITS.length) {
        await tools.pause(BUSY_WAITS[busy++]!);
      } else if (background && isUnexplained(error) && !isGone(error)) {
        // Google doesn't list which models can work in the background. Perhaps this one can't, so wait for the answer instead.
        background = false;
      } else if (previous && job.continues && (isGone(error) || isUnexplained(error))) {
        // Google keeps generations for a limited time. Send our own copy of the file instead.
        previous = undefined;
        media = [...files, ...(await attachAll(tools.key, [job.continues.fallback]))];
      } else {
        throw error;
      }
    }
  }
}

const isGone = ({ status, detail }: GoogleError): boolean =>
  status === 404 || (status === 400 && /previous.?interaction|interaction.{0,40}(not found|expired|exist)/i.test(detail));

/** A failed check says nothing about the generation itself, so keep looking until the time is up. */
async function poll(key: string, last: Interaction): Promise<Interaction> {
  try {
    return await getInteraction(key, last.id ?? "");
  } catch (error) {
    if (error instanceof GoogleError && (error.status >= 500 || error.status === 429)) return last;
    throw error;
  }
}

async function collect(item: Item, interaction: Interaction, key: string): Promise<Result> {
  const output = readOutput(interaction);
  if (output.media.length === 0) throw explainEmpty(item, interaction, output.text);
  const files = await Promise.all(output.media.map((part) => store(item, part, key)));
  return { files, text: output.text, googleId: interaction.id };
}

function explainEmpty(item: Item, interaction: Interaction, text: string): UserError {
  const failure = readFailure(interaction);
  if (failure) return new UserError(`Google couldn't make this: ${failure.detail}`, failure.hint);
  if (text) return new UserError(`Google answered with words instead: ${text.slice(0, 500)}`, "Rephrase the prompt and try again.");
  if (item.kind === "video" && item.from) {
    return new UserError(
      "Google returned no video.",
      "Google doesn't allow editing uploaded videos in the EEA, Switzerland, the UK and some US states. Videos made here can still be edited.",
    );
  }
  return new UserError(`Google finished without a result (${interaction.status ?? "no status"}).`, "Rephrase the prompt and try again.");
}

async function store(item: Item, part: ContentPart, key: string): Promise<MediaFile> {
  let bytes = part.data
    ? new Uint8Array(Buffer.from(part.data, "base64"))
    : await readLimited(await downloadFile(key, part.uri!), LARGEST_RESULT);
  if (/^audio\/(l16|pcm)/i.test(part.mime_type ?? "")) bytes = addWavHeader(bytes, part);
  const mime = sniff(bytes) ?? cleanMime(part.mime_type ?? "");
  return saveMedia(bytes, mime, safeName(item.title, mime));
}

/** Some speech models answer with bare samples, which no player can open. */
function addWavHeader(samples: Uint8Array<ArrayBuffer>, part: ContentPart): Uint8Array<ArrayBuffer> {
  const rate = part.sample_rate ?? Number(/rate=(\d+)/.exec(part.mime_type ?? "")?.[1] ?? 24_000);
  const channels = part.channels ?? 1;
  const out = new Uint8Array(44 + samples.length);
  const view = new DataView(out.buffer);
  const word = (at: number, value: string) => out.set(Buffer.from(value, "latin1"), at);
  word(0, "RIFF");
  view.setUint32(4, 36 + samples.length, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  word(36, "data");
  view.setUint32(40, samples.length, true);
  out.set(samples, 44);
  return out;
}

/** Turns stored files into something Google can read. */
export async function attachAll(key: string, inputs: JobInput[]): Promise<ContentPart[]> {
  const total = inputs.reduce((sum, { file }) => sum + file.size, 0);
  return Promise.all(
    inputs.map(async ({ file, as }) => {
      const bytes = await loadMedia(file);
      const mime_type = googleMime(file.mime);
      if (as !== "video" && total <= INLINE_BYTES) return { type: as, data: Buffer.from(bytes).toString("base64"), mime_type };
      return { type: as, uri: await uploadFile(key, bytes, mime_type, file.name), mime_type };
    }),
  );
}

const googleMime = (mime: string): string => ({ "video/quicktime": "video/mov", "audio/mp4": "audio/m4a" })[mime] ?? mime;
