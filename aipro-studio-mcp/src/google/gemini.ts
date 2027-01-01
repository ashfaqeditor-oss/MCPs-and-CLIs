import { setTimeout as pause } from "node:timers/promises";
import { fetch as longFetch } from "undici";
import { UserError } from "../errors.ts";
import type { TokenSource } from "./account.ts";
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
}

interface Problem {
  /** A word such as "invalid_request" from the Interactions API, a number elsewhere. */
  code?: number | string;
  message?: string;
}

export interface Interaction {
  id?: string;
  status?: string;
  model?: string;
  steps?: { type: string; content?: ContentPart[]; error?: Problem }[];
  errors?: Problem[];
  error?: Problem;
}

// ---------------------------------------------------------------- requests

type Options = NonNullable<Parameters<typeof longFetch>[1]> & { headers?: Record<string, string> };

/**
 * Sends a request in the person's name. An access token can end early, so a refused one is replaced
 * once. It only ever goes to Google's API host.
 */
async function send(google: TokenSource, path: string, options: Options) {
  for (let fresh = false; ; fresh = true) {
    const headers = { ...options.headers, Authorization: `Bearer ${await google(fresh)}` };
    const response = await longFetch(`${base()}${path}`, { dispatcher: patient, ...options, headers });
    if (response.status !== 401 || fresh) return response;
    await response.body?.cancel();
  }
}

async function call<T>(google: TokenSource, method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  let response;
  let text;
  try {
    response = await send(google, path, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "Api-Revision": REVISION, ...(body !== undefined && { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    text = await response.text();
  } catch (error) {
    if (error instanceof UserError) throw error;
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    throw new GoogleError(504, timedOut ? "TIMEOUT" : "NETWORK", timedOut ? "no answer in time" : "the connection failed", "Try again in a minute.");
  }
  if (!response.ok) throw readError(response.status, text);
  return (text ? JSON.parse(text) : {}) as T;
}

/**
 * Google answers in two styles. The Interactions API puts a word in `code`. Its gateway and the older
 * endpoints put a number there and the word in `status` or `details`, sometimes all inside a list.
 */
export function readError(status: number, text: string): GoogleError {
  let problem: (Problem & { status?: string; details?: { reason?: string }[] }) | undefined;
  try {
    const value = JSON.parse(text);
    problem = (Array.isArray(value) ? value[0] : value)?.error;
  } catch {
    // Not JSON: a proxy or a gateway answered.
  }
  const detail = problem?.message?.trim() || `HTTP ${status}`;
  const word = typeof problem?.code === "string" ? problem.code : problem?.status;
  const code = problem?.details?.find((item) => item.reason)?.reason ?? word ?? `HTTP_${status}`;
  return new GoogleError(status, code, detail, hintFor(status, code, detail));
}

/** What the person can do about it. Codes: https://ai.google.dev/gemini-api/docs/api-errors */
function hintFor(status: number, code: string, detail: string): string | undefined {
  const about = `${code} ${detail}`;
  if (isApiOff({ code, detail })) return "Turn on the Gemini API for your Google Cloud project, wait a minute, then try again.";
  if (status === 401 || lacksPermission({ code, detail })) return "Disconnect this connector in your chat app, then connect it again.";
  if (status === 402 || /payment_required|prepa(y|id)/i.test(about)) {
    return "The prepaid balance of your Google project is used up. Add to it at aistudio.google.com/billing. Google's monthly plan credits also pause while that balance is empty.";
  }
  if (needsBilling(about)) {
    return "Google charges for this, so your Google project needs billing turned on. You can do that at aistudio.google.com/billing. With Google AI Pro, you can also claim monthly credits for it in Google AI Studio.";
  }
  if (status === 403) return "Your Google account or project isn't allowed to use this. Check the project in Google AI Studio.";
  if (status === 404) return "Google doesn't offer that model or item to your project.";
  if (/prohibited|safety|recitation|spii|blocklist|blocked|policy/i.test(about)) {
    return "Google's safety filter stopped this one. Rephrase the prompt, or remove real people and brands from the references.";
  }
  if (isDailyLimit(about)) return "Your Google project used up its limit for today. It resets at midnight Pacific time.";
  if (status === 429 || isBusyCode(code)) return "Google is busy, or too much was asked for at once. Wait a minute and try again.";
  if (status >= 500 && status !== 501) return "Google's service is busy. Try again in a minute.";
  return undefined;
}

/** Google's usual "too many requests" text also says "check your plan and billing details", so the word alone means nothing. */
const needsBilling = (about: string): boolean =>
  /free.?tier|limit: 0\b|paid tier|billing_disabled|failed_precondition|billing (is |has )?(not|disabled|off)|(enable|set up|turn on|requires?) (\w+ )?billing/i.test(about);

/** The sign-in works, but the project behind it hasn't turned on the Gemini API. */
export const isApiOff = ({ code, detail }: Pick<GoogleError, "code" | "detail">): boolean =>
  /SERVICE_DISABLED|has not been used in project|API is disabled/i.test(`${code} ${detail}`);

/** The sign-in works, but doesn't include a permission that Google wants for this. */
export const lacksPermission = ({ code, detail }: Pick<GoogleError, "code" | "detail">): boolean =>
  /SCOPE_INSUFFICIENT|insufficient (authentication )?scope/i.test(`${code} ${detail}`);

const isDailyLimit = (about: string): boolean => /quota_exceeded|per.?day|daily/i.test(about);
const isBusyCode = (code: string): boolean =>
  /^(RESOURCE_EXHAUSTED|rate_limit_exceeded|too_many_requests|(SERVICE_)?UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|api_error)$/i.test(code);

/** True when the same request is likely to work a little later. Nothing was made, so nothing was charged. */
export function isBusy({ status, code, detail }: Pick<GoogleError, "code" | "detail"> & { status?: number }): boolean {
  const about = `${code} ${detail}`;
  if (isDailyLimit(about) || needsBilling(about) || /spend(ing)? (cap|limit)/i.test(about)) return false;
  return status === undefined ? isBusyCode(code) : status === 429 || status === 503;
}

// ---------------------------------------------------------------- interactions

export function createInteraction(google: TokenSource, body: object, timeoutMs: number): Promise<Interaction> {
  return call(google, "POST", "/v1beta/interactions", body, timeoutMs);
}

export function getInteraction(google: TokenSource, id: string): Promise<Interaction> {
  return call(google, "GET", `/v1beta/interactions/${encodeURIComponent(id)}`, undefined, 60_000);
}

/**
 * Finds out, for free, whether Google accepts a new sign-in. These are the four kinds of request a
 * generation needs, each for something that doesn't exist. Being told so is the good answer.
 * Throws when the sign-in itself has ended.
 */
export async function findRefusal(google: TokenSource): Promise<GoogleError | undefined> {
  await google();
  const nothing = "sign-in-check";
  const answers = await Promise.allSettled([
    call(google, "POST", "/v1beta/interactions", { model: nothing, input: "Hello" }, 10_000),
    call(google, "GET", `/v1beta/interactions/${nothing}`, undefined, 10_000),
    call(google, "GET", "/v1beta/files?pageSize=1", undefined, 10_000),
    call(google, "GET", `/v1beta/files/${nothing}:download?alt=media`, undefined, 10_000),
  ]);
  const errors = answers.flatMap((answer) => (answer.status === "rejected" && answer.reason instanceof GoogleError ? [answer.reason] : []));
  return errors.find(isApiOff) ?? errors.find(lacksPermission) ?? errors.find(({ status }) => status === 401);
}

const WORKING = new Set(["queued", "in_progress"]);
export const isWorking = (interaction: Interaction): boolean => WORKING.has(interaction.status ?? "");

export interface Output {
  text: string;
  media: ContentPart[];
}

/**
 * Collects what the model made. Google's SDKs offer this as `output_image` and so on, but the REST
 * reply only has steps: everything after the last user input is the answer.
 */
export function readOutput(interaction: Interaction): Output {
  const steps = interaction.steps ?? [];
  const lastInput = steps.findLastIndex((step) => step.type === "user_input");
  const parts = steps
    .slice(lastInput + 1)
    .filter((step) => step.type === "model_output")
    .flatMap((step) => step.content ?? []);
  return {
    text: parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("").trim(),
    media: parts.filter((part) => ["image", "video"].includes(part.type) && (part.data || part.uri)),
  };
}

/** Why a finished interaction has nothing to show. Background jobs report their problems here instead of as an HTTP error. */
export function readFailure(interaction: Interaction): { code: string; detail: string; hint?: string } | undefined {
  const problem =
    interaction.error ?? interaction.errors?.[0] ?? interaction.steps?.findLast((step) => step.error)?.error;
  if (!problem) return undefined;
  const code = String(problem.code ?? "");
  const detail = problem.message?.trim() || code;
  return { code, detail, hint: hintFor(0, code, detail) };
}

/** A refusal that says nothing the person could act on. */
export const isUnexplained = ({ status, hint }: GoogleError): boolean => status === 501 || (status === 400 && !hint);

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
export async function uploadFile(google: TokenSource, bytes: Uint8Array, mime: string, name: string): Promise<string> {
  const start = await send(google, "/upload/v1beta/files", {
    method: "POST",
    headers: {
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

  file = await untilReady(google, file);
  if (file.state === "FAILED") throw new UserError(`Google couldn't read ${name}.`, file.error?.message ?? "Try converting it to MP4, PNG or JPEG.");
  return file.uri;
}

async function untilReady(google: TokenSource, file: GoogleFile): Promise<GoogleFile> {
  const deadline = Date.now() + 3 * 60_000;
  while (file.state === "PROCESSING" && Date.now() < deadline) {
    await pause(2000);
    file = await call<GoogleFile>(google, "GET", `/v1beta/${file.name}`);
  }
  return file;
}

/** Opens a generated file. Files on Google's API host need the sign-in, other links from Google open without it. */
export async function downloadFile(google: TokenSource, uri: string): Promise<ReadableStream<Uint8Array>> {
  const url = new URL(uri, base());
  const name = url.origin === new URL(base()).origin ? /\/files\/([\w-]+)/.exec(url.pathname)?.[1] : undefined;
  if (name) {
    // A finished video can take a moment to become available.
    const file = await untilReady(google, await call<GoogleFile>(google, "GET", `/v1beta/files/${name}`));
    if (file.state === "FAILED") throw new GoogleError(502, "FILE_FAILED", file.error?.message ?? "the finished file is not available", "Ask again to make a new one.");
  }
  const options = { signal: AbortSignal.timeout(5 * 60_000) };
  const response = name ? await send(google, `/v1beta/files/${name}:download?alt=media`, options) : await longFetch(url, { dispatcher: patient, ...options });
  if (!response.ok || !response.body) throw readError(response.status, await response.text());
  return response.body as unknown as ReadableStream<Uint8Array>;
}
