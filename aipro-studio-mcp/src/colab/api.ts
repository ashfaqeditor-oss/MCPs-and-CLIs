import { fetch as longFetch } from "undici";
import { UserError } from "../errors.ts";
import { colabHost, patient } from "../google/hosts.ts";
import type { TokenSource } from "./link.ts";

export interface Runtime {
  name: string;
  runtimeSpec?: Spec;
  connectionInfo?: { url: string; token: string; expireTime?: string };
}

export interface Spec {
  variant: string;
  accelerator: string;
  shape: string;
}

export interface Execution {
  stdout?: string;
  stderr?: string;
  result?: string;
  executionError?: { name?: string; value?: string; traceback?: string[] };
  session?: string;
  outputTruncated?: boolean;
}

const CODES = /\b(DEADLINE_EXCEEDED|UNAVAILABLE|FAILED_PRECONDITION|RESOURCE_EXHAUSTED|ABORTED|NOT_FOUND|PERMISSION_DENIED|UNAUTHENTICATED|INVALID_ARGUMENT)\b/;

export class ColabError extends UserError {
  readonly code: string;
  constructor(code: string, detail: string) {
    super(`Google Colab returned an error: ${detail}`, HINTS[code]);
    this.code = code;
  }
}

const HINTS: Record<string, string> = {
  FAILED_PRECONDITION: "That machine isn't available now: no capacity, no compute units left, or too many machines running. Try without a GPU, or stop one with colab_stop.",
  RESOURCE_EXHAUSTED: "Colab is limiting requests. Try again in a few minutes.",
  ABORTED: "The Python session stopped, usually because it ran out of memory. Run the setup again, or use a bigger machine.",
  PERMISSION_DENIED: "Check that the Google Colab API is turned on in the Google Cloud project you linked.",
};

interface Reply {
  result?: { isError?: boolean; content?: { type: string; text?: string }[]; structuredContent?: unknown };
  error?: { code?: number; message?: string };
}

/** Calls one tool on Google's own Colab MCP server. */
export async function callColab<T>(token: TokenSource, tool: string, args: object, timeoutMs = 60_000): Promise<T> {
  let response = await send(await token(), tool, args, timeoutMs);
  if (response.status === 401) response = await send(await token(true), tool, args, timeoutMs);
  const text = await response.text();
  if (!response.ok) throw asError(text, `HTTP ${response.status}`);

  const reply = readReply(text, response.headers.get("content-type") ?? "");
  const said = reply?.result?.content?.map((part) => part.text ?? "").join("\n") ?? "";
  if (!reply || reply.error) throw asError(reply?.error?.message ?? "", "no answer");
  if (reply.result?.isError) throw asError(said, "no reason given");
  return (reply.result?.structuredContent ?? (said ? JSON.parse(said) : {})) as T;
}

async function send(token: string, tool: string, args: object, timeoutMs: number) {
  try {
    return await longFetch(`${colabHost()}/mcp`, {
      method: "POST",
      dispatcher: patient,
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    });
  } catch {
    throw new ColabError("UNAVAILABLE", "the connection was lost");
  }
}

/** The answer is either plain JSON or the last message of an event stream. */
export function readReply(text: string, contentType: string): Reply | undefined {
  if (!contentType.includes("text/event-stream")) return JSON.parse(text) as Reply;
  return text
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n"),
    )
    .filter(Boolean)
    .map((data) => JSON.parse(data) as Reply)
    .findLast((message) => message.result || message.error);
}

function asError(text: string, fallback: string): ColabError {
  let detail = text.trim();
  try {
    const parsed = JSON.parse(detail) as { error?: { message?: string; status?: string } };
    if (parsed.error) detail = [parsed.error.status, parsed.error.message].filter(Boolean).join(": ");
  } catch {
    // Already plain text.
  }
  return new ColabError(CODES.exec(detail)?.[1] ?? "UNKNOWN", (detail || fallback).slice(0, 600));
}

export async function listRuntimes(token: TokenSource): Promise<Runtime[]> {
  return (await callColab<{ runtimes?: Runtime[] }>(token, "list_runtimes", {})).runtimes ?? [];
}

export async function listSpecs(token: TokenSource): Promise<{ key: Spec; eligible?: boolean }[]> {
  return (await callColab<{ runtimeSpecs?: { key: Spec; eligible?: boolean }[] }>(token, "list_runtime_specs", {})).runtimeSpecs ?? [];
}

/** Sends a file straight to the machine. */
export async function putFile(runtime: Runtime, path: string, bytes: Uint8Array): Promise<void> {
  const piece = 24 * 1024 * 1024;
  const pieces = Math.max(1, Math.ceil(bytes.length / piece));
  for (let i = 0; i < pieces; i++) {
    const response = await longFetch(`${runtime.connectionInfo!.url}/api/contents/${encodePath(path)}`, {
      method: "PUT",
      dispatcher: patient,
      headers: { "X-Colab-Runtime-Proxy-Token": runtime.connectionInfo!.token, "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "file",
        format: "base64",
        content: Buffer.from(bytes.subarray(i * piece, (i + 1) * piece)).toString("base64"),
        ...(pieces > 1 && { chunk: i === pieces - 1 ? -1 : i + 1 }),
      }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new ColabError("UNKNOWN", `${path} could not be copied to the machine (HTTP ${response.status})`);
  }
}

export async function getFile(runtime: Runtime, path: string): Promise<ReadableStream<Uint8Array>> {
  const response = await longFetch(`${runtime.connectionInfo!.url}/files/${encodePath(path)}`, {
    dispatcher: patient,
    headers: { "X-Colab-Runtime-Proxy-Token": runtime.connectionInfo!.token },
  });
  if (!response.ok || !response.body) throw new ColabError("UNKNOWN", `${path} could not be read (HTTP ${response.status})`);
  return response.body as unknown as ReadableStream<Uint8Array>;
}

const encodePath = (path: string): string => path.replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/");
