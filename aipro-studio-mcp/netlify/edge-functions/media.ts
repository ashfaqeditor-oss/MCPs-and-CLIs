import { getStore } from "@netlify/blobs";
import type { Config } from "@netlify/edge-functions";
import { PART_BYTES, type PartInfo } from "../../src/parts.ts";

/**
 * Serves stored files. An edge function can send files of any size, and answering range requests
 * lets people skip through a video without downloading all of it.
 */
export default async (request: Request): Promise<Response> => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: SHARED });
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });

  const url = new URL(request.url);
  const id = /^\/media\/([0-9a-z]{26})(?:\.[a-z0-9]+)?$/.exec(url.pathname)?.[1];
  const store = getStore({ name: "media", consistency: "strong" });
  const entry = id ? await store.getMetadata(`${id}/0`) : null;
  if (!entry) return new Response("This file doesn't exist or was deleted.", { status: 404, headers: SHARED });
  const { mime, size, name } = entry.metadata as unknown as PartInfo;

  const headers = new Headers({
    ...SHARED,
    "Content-Type": mime,
    "Content-Disposition": `${url.searchParams.has("download") ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "Cache-Control": "private, max-age=86400",
    "Accept-Ranges": "bytes",
    ETag: `"${id}"`,
  });
  if (request.headers.get("if-none-match") === `"${id}"`) return new Response(null, { status: 304, headers });

  const range = readRange(request.headers.get("range"), size);
  if (range === "invalid") {
    headers.set("Content-Range", `bytes */${size}`);
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = range ?? [0, size - 1];
  headers.set("Content-Length", String(end - start + 1));
  if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
  const body = request.method === "HEAD" ? null : readParts(start, end, (index) => store.get(`${id}/${index}`, { type: "arrayBuffer" }));
  return new Response(body, { status: range ? 206 : 200, headers });
};

const SHARED = {
  // The player in the chat runs on another address, so it needs permission to load these.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Range",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Disposition",
  "Cross-Origin-Resource-Policy": "cross-origin",
  // Only plain media and documents are ever stored, and browsers must not guess otherwise.
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

/** Reads a header such as "bytes=0-1023". Anything unusual gets the whole file, as the standard allows. */
function readRange(header: string | null, size: number): [number, number] | "invalid" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? "");
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || start >= size ? "invalid" : [start, end];
}

/** Fetches one part at a time, only as fast as the player takes them. */
function readParts(start: number, end: number, load: (index: number) => Promise<ArrayBuffer | null>): ReadableStream<Uint8Array> {
  let position = start;
  return new ReadableStream(
    {
      async pull(controller) {
        if (position > end) return controller.close();
        const index = Math.floor(position / PART_BYTES);
        const part = await load(index);
        if (!part) return controller.error(new Error("Part of the file is missing"));
        const offset = index * PART_BYTES;
        controller.enqueue(new Uint8Array(part).subarray(position - offset, end - offset + 1));
        position = offset + PART_BYTES;
      },
    },
    { highWaterMark: 0 },
  );
}

export const config: Config = { path: "/media/*" };
