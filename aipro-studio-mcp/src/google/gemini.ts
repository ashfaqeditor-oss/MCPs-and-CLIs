import { fetch as longFetch } from "undici";
import { UserError } from "../errors.ts";
import { geminiHost as base, patient } from "./hosts.ts";

/** The version of the Interactions API this server was written for. */
const REVISION = "2026-05-20";

export class GoogleError extends UserError {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  constructor(status: number, code: string, detail: string, hint?: string) {
    super(`Google returned an error: ${detail}`, hint);
    this.name = "GoogleError";
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export interface ContentPart {
  type: string;
  text?: string;
  data?: string;
  uri?: string;
  mime_type?: string;
  sample_rate?: number;
  channels?: number;
  annotations?: { type: string; url?: string; title?: string; speaker?: string; style?: string }[];
}

export interface Interaction {
  id?: string;
  status?: string;
  model?: string;
  steps?: { type: string; content?: ContentPart[]; error?: { code?: number | string; message?: string } }[];
  errors?: { code?: number | string; message?: string }[];
  error?: { code?: number | string; message?: string };
}

export interface ModelInfo {
  name: string;
  displayName?: string;
  description?: string;
}

// ---------------------------------------------------------------- requests

async function call<T>(key: string, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  let response;
  try {
    response = await longFetch(`${base()}${path}`, {
      method,
      dispatcher: patient,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "x-goog-api-key": key,
        "Api-Revision": REVISION,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new GoogleError(504, timedOut ? "TIMEOUT" : "NETWORK", timedOut ? "no answer in time" : "the connection failed", "Try again in a minute.");
  }
  const text = await response.text();
  if (!response.ok) throw readError(response.status, text);
  return (text ? JSON.parse(text) : {}) as T;
}

/** Some endpoints wrap the error in a list, so both shapes are accepted. */
export function readError(status: number, text: string): GoogleError {
  let parsed: { error?: { status?: string; message?: string; details?: { reason?: string }[] } } | undefined;
  try {
    const value = JSON.parse(text);
    parsed = Array.isArray(value) ? value[0] : value;
  } catch {
    // Not JSON: a proxy or a gateway answered.
  }
  const detail = parsed?.error?.message?.trim() || `HTTP ${status}`;
  const reason = parsed?.error?.details?.find((item) => item.reason)?.reason;
  const code = reason ?? parsed?.error?.status ?? `HTTP_${status}`;
  return new GoogleError(status, code, detail, hintFor(status, code, detail));
}

export function hintFor(status: number, code: string, detail: string): string | undefined {
  if (/API_KEY_INVALID|API key not valid|API key expired/i.test(`${code} ${detail}`)) {
    return "The Gemini API key no longer works. Create a new one in Google AI Studio, then disconnect this connector and connect it again.";
  }
  if (/free.?tier|limit: 0|billing|paid tier|prepay|FAILED_PRECONDITION/i.test(`${code} ${detail}`)) {
    return "This model needs a key with billing turned on. Turn it on for the key's project in Google AI Studio (aistudio.google.com), then try again.";
  }
  if (/PROHIBITED|SAFETY|blocked|policy/i.test(`${code} ${detail}`)) {
    return "Google's safety filter stopped this one. Rephrase the prompt, or remove real people, brands or vocals from the references.";
  }
  if (status === 403) return "This key isn't allowed to use that model. Check the key's project and restrictions in Google AI Studio.";
  if (status === 404) return "Google doesn't offer that model or item to this key. list_models shows what it does offer.";
  if (status === 429) return "The key reached its rate or spending limit. Wait a minute, or check the limits in Google AI Studio.";
  if (status >= 500) return "Google's service is busy. Try again in a minute.";
  return undefined;
}

// ---------------------------------------------------------------- models and interactions

export async function checkKey(key: string): Promise<void> {
  await call(key, "GET", "/v1beta/models?pageSize=1", undefined, 15_000);
}

export async function listModels(key: string): Promise<ModelInfo[]> {
  const reply = await call<{ models?: ModelInfo[] }>(key, "GET", "/v1beta/models?pageSize=1000");
  return reply.models ?? [];
}

export function createInteraction(key: string, body: object, timeoutMs: number): Promise<Interaction> {
  return call(key, "POST", "/v1beta/interactions", body, timeoutMs);
}

export function getInteraction(key: string, id: string): Promise<Interaction> {
  return call(key, "GET", `/v1beta/interactions/${encodeURIComponent(id)}`, undefined, 60_000);
}

export async function cancelInteraction(key: string, id: string): Promise<void> {
  await call(key, "POST", `/v1beta/interactions/${encodeURIComponent(id)}/cancel`, {});
}

const WORKING = new Set(["queued", "in_progress"]);
export const isWorking = (interaction: Interaction): boolean => WORKING.has(interaction.status ?? "");

export interface Output {
  text: string;
  media: ContentPart[];
  sources: { url: string; title?: string }[];
}

/**
 * Collects what the model made. Google's SDKs offer this as `output_image`, `output_text` and so on,
 * but the REST reply only has steps: everything after the last user input is the answer.
 */
export function readOutput(interaction: Interaction): Output {
  const steps = interaction.steps ?? [];
  const lastInput = steps.findLastIndex((step) => step.type === "user_input");
  const parts = steps
    .slice(lastInput + 1)
    .filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? []);
  const sources = new Map<string, { url: string; title?: string }>();
  for (const note of parts.flatMap((part) => part.annotations ?? [])) {
    if (note.type === "url_citation" && note.url) sources.set(note.url, { url: note.url, title: note.title });
  }
  return {
    text: parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("").trim(),
    media: parts.filter((part) => ["image", "video", "audio"].includes(part.type) && (part.data || part.uri)),
    sources: [...sources.values()],
  };
}

/** The reason a finished interaction has nothing to show, in Google's words when it gives any. */
export function readFailure(interaction: Interaction): string | undefined {
  const problem =
    interaction.error ?? interaction.errors?.[0] ?? interaction.steps?.findLast((step) => step.error)?.error;
  return problem?.message ?? (problem?.code === undefined ? undefined : String(problem.code));
}

// ---------------------------------------------------------------- files

interface GoogleFile {
  name: string;
  uri: string;
  mimeType?: string;
  state?: string;
  error?: { message?: string };
}

const PART = 8 * 1024 * 1024;

/** Uploads to Google's Files API, which keeps files for 48 hours, and waits until it is usable. */
export async function uploadFile(key: string, bytes: Uint8Array, mime: string, name: string): Promise<string> {
  const start = await longFetch(`${base()}/upload/v1beta/files`, {
    method: "POST",
    dispatcher: patient,
    headers: {
      "x-goog-api-key": key,
      "Content-Type": "application/json",
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": String(bytes.length),
      "X-Goog-Upload-Header-Content-Type": mime,
    },
    body: JSON.stringify({ file: { displayName: name.slice(0, 100) } }),
  });
  if (!start.ok) throw readError(start.status, await start.text());
  const address = start.headers.get("x-goog-upload-url");
  if (!address) throw new GoogleError(502, "UPLOAD", "the upload did not start", "Try again in a minute.");

  let file: GoogleFile | undefined;
  for (let offset = 0; offset < bytes.length; offset += PART) {
    const last = offset + PART >= bytes.length;
    const reply = await longFetch(address, {
      method: "POST",
      dispatcher: patient,
      headers: { "X-Goog-Upload-Command": last ? "upload, finalize" : "upload", "X-Goog-Upload-Offset": String(offset) },
      body: bytes.subarray(offset, offset + PART),
    });
    const text = await reply.text();
    if (!reply.ok) throw readError(reply.status, text);
    if (last) file = (JSON.parse(text) as { file: GoogleFile }).file;
  }
  if (!file) throw new GoogleError(502, "UPLOAD", "the upload did not finish", "Try again in a minute.");

  const deadline = Date.now() + 3 * 60_000;
  while (file.state === "PROCESSING" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    file = await call<GoogleFile>(key, "GET", `/v1beta/${file.name}`);
  }
  if (file.state === "FAILED") throw new UserError(`Google couldn't read ${name}.`, file.error?.message ?? "Try converting it to MP4, PNG or JPEG.");
  return file.uri;
}

/** Opens a generated file. The API key is only ever sent to Google's API host. */
export async function downloadFile(key: string, uri: string): Promise<ReadableStream<Uint8Array>> {
  const url = new URL(uri, base());
  const ours = url.origin === new URL(base()).origin;
  const name = /\/files\/([\w-]+)/.exec(url.pathname)?.[1];
  const address = ours && name ? `${base()}/v1beta/files/${name}:download?alt=media` : url.href;
  const response = await longFetch(address, {
    dispatcher: patient,
    signal: AbortSignal.timeout(5 * 60_000),
    headers: ours ? { "x-goog-api-key": key } : {},
  });
  if (!response.ok || !response.body) throw readError(response.status, await response.text());
  return response.body as unknown as ReadableStream<Uint8Array>;
}
