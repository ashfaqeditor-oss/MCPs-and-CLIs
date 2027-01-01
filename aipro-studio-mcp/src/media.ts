import { UserError } from "./errors.ts";
import { extensionOf } from "./filetypes.ts";
import { randomChars } from "./ids.ts";
import { PART_BYTES, type PartInfo } from "./parts.ts";
import { mediaStore } from "./stores.ts";

/** A stored file, as it appears in a library record. */
export interface MediaFile {
  id: string;
  mime: string;
  size: number;
  name: string;
}

export const MEDIA_ID = /^[0-9a-z]{26}$/;

/** The ID is 130 random bits, so a link can't be guessed. Anyone who has the link can open it. */
export const newMediaId = (): string => randomChars(26);

export const mediaUrl = (origin: string, file: Pick<MediaFile, "id" | "mime">): string =>
  `${origin}/media/${file.id}.${extensionOf(file.mime)}`;

export const partCount = (size: number): number => Math.max(1, Math.ceil(size / PART_BYTES));

export async function savePart(file: MediaFile, index: number, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const metadata: PartInfo = { mime: file.mime, size: file.size, name: file.name };
  await mediaStore().set(`${file.id}/${index}`, new Blob([bytes]), { metadata: { ...metadata } });
}

export async function saveMedia(bytes: Uint8Array<ArrayBuffer>, mime: string, name: string): Promise<MediaFile> {
  const file: MediaFile = { id: newMediaId(), mime, size: bytes.length, name };
  const indexes = Array.from({ length: partCount(bytes.length) }, (_, index) => index);
  await Promise.all(indexes.map((i) => savePart(file, i, bytes.subarray(i * PART_BYTES, (i + 1) * PART_BYTES))));
  return file;
}

export async function loadMedia(file: Pick<MediaFile, "id" | "size">): Promise<Uint8Array<ArrayBuffer>> {
  const store = mediaStore();
  const out = new Uint8Array(file.size);
  const indexes = Array.from({ length: partCount(file.size) }, (_, index) => index);
  await Promise.all(
    indexes.map(async (i) => {
      const part = await store.get(`${file.id}/${i}`, { type: "arrayBuffer" });
      if (!part) throw new UserError("One of the files is no longer stored.", "Upload or generate it again.");
      out.set(new Uint8Array(part), i * PART_BYTES);
    }),
  );
  return out;
}

export async function deleteMedia(file: Pick<MediaFile, "id" | "size">): Promise<void> {
  const store = mediaStore();
  await Promise.all(Array.from({ length: partCount(file.size) }, (_, i) => store.delete(`${file.id}/${i}`)));
}

/** Reads a stream into memory, giving up as soon as it passes the limit. */
export async function readLimited(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new UserError(`The file is larger than ${Math.round(limit / 1024 / 1024)} MB.`);
    chunks.push(chunk);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
