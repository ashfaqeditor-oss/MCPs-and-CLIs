import { setTimeout as pause } from "node:timers/promises";
import { runNotebook } from "./colab/run.ts";
import { inSeconds, seal, unseal } from "./crypto.ts";
import { describeError } from "./errors.ts";
import { generate } from "./google/generate.ts";
import { randomChars } from "./ids.ts";
import { isFinished, type Item, updateItem } from "./library.ts";
import { deleteMedia } from "./media.ts";

/** What a worker needs to know. It travels encrypted, because it carries the person's API key. */
export interface Ticket {
  uid: string;
  key: string;
  id: string;
}

export interface JobTools extends Ticket {
  /** Changes the record. Returns null, and ends the job, when it was deleted or another worker took over. */
  save(change: (item: Item) => Item | null): Promise<Item | null>;
  /** Waits, or throws when the job should end. */
  pause(ms: number): Promise<void>;
  /** Milliseconds until Netlify stops this function. */
  timeLeft(): number;
}

/** The job isn't done, but this worker has to stop. The next one carries on from the saved state. */
export class OutOfTime extends Error {}
class Cancelled extends Error {}

/** Netlify stops background functions after 15 minutes. */
const BUDGET_MS = 14 * 60_000;
const CHECK_IN_MS = 20_000;
/** A worker that has been silent for this long is gone. */
const SILENT_MS = 75_000;
/** A job nobody picked up in this time never reached a worker. */
const UNCLAIMED_MS = 30_000;
const GIVE_UP_MS = 3 * 60 * 60_000;

export const WORKER_PATH = "/internal/run";

export async function startWorker(origin: string, { uid, key, id }: Ticket): Promise<void> {
  const ticket = await seal("ticket", { uid, key, id, exp: inSeconds(60 * 60) });
  const response = await fetch(`${origin}${WORKER_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: ticket,
    signal: AbortSignal.timeout(15_000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error(`The worker did not start: HTTP ${response.status}`);
}

export const readTicket = (text: string): Promise<Ticket | null> => unseal<Ticket>("ticket", text);

/** True when a job is unfinished and nobody is working on it. */
export function needsWorker(item: Item): boolean {
  if (isFinished(item) || !item.job) return false;
  const silence = Date.now() - (item.worker?.seenAt ?? item.updatedAt);
  return silence > (item.worker ? SILENT_MS : UNCLAIMED_MS);
}

export async function runJob(ticket: Ticket): Promise<void> {
  const { uid, key, id } = ticket;
  const me = randomChars(12);
  const item = await updateItem(uid, id, (current) => {
    const taken = current.worker && Date.now() - current.worker.seenAt < SILENT_MS;
    if (isFinished(current) || !current.job || taken) return null;
    return { ...current, status: "working", worker: { id: me, seenAt: Date.now() } };
  });
  if (!item?.job) return;

  const end = Date.now() + BUDGET_MS;
  let cancelled = false;
  let lastSave: Promise<unknown> = Promise.resolve();
  const tools: JobTools = {
    uid,
    key,
    id,
    save(change) {
      // One at a time: four images of one order report back at the same moment.
      const saving = lastSave.then(async () => {
        const saved = await updateItem(uid, id, (current) => (current.worker?.id === me ? change(current) : null));
        if (!saved) cancelled = true;
        return saved;
      });
      lastSave = saving.catch(() => undefined);
      return saving;
    },
    async pause(ms) {
      await pause(ms);
      if (cancelled) throw new Cancelled();
      if (Date.now() > end) throw new OutOfTime();
    },
    timeLeft: () => Math.max(1_000, end - Date.now()),
  };
  const checkIn = setInterval(() => {
    tools.save((current) => ({ ...current, worker: { id: me, seenAt: Date.now() } })).catch((error) => console.error("Check-in failed:", error));
  }, CHECK_IN_MS);

  try {
    const result = item.job.type === "generate" ? await generate(item, item.job, tools) : await runNotebook(item, item.job, tools);
    const saved = await tools.save((current) => ({ ...current, ...result, status: result.status ?? "done", job: undefined, worker: undefined }));
    // Deleted while it was being made: don't leave the files behind.
    if (!saved) await Promise.all((result.files ?? []).map(deleteMedia));
  } catch (error) {
    if (error instanceof Cancelled) return;
    if (error instanceof OutOfTime && Date.now() - item.createdAt < GIVE_UP_MS) {
      await tools.save((current) => ({ ...current, worker: undefined }));
      return;
    }
    const problem = error instanceof OutOfTime ? { message: "This took too long and was stopped." } : describeError(error);
    await tools.save((current) => ({ ...current, status: "failed", error: problem, job: undefined, worker: undefined }));
  } finally {
    clearInterval(checkIn);
  }
}
