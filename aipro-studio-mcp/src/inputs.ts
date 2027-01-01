import { UserError } from "./errors.ts";
import { fetchPublic } from "./fetch-public.ts";
import { cleanMime, kindOf, type MediaKind, safeName, sniff } from "./filetypes.ts";
import { createItem, isItemId, type Item, type JobInput, newItem, readItem } from "./library.ts";
import { MEDIA_ID, type MediaFile, saveMedia } from "./media.ts";
import type { PartInfo } from "./parts.ts";
import { mediaStore } from "./stores.ts";

const MB = 1024 * 1024;
const LINK_LIMIT = 100 * MB;

export interface Caller {
  uid: string;
  key: string;
  /** This site's address, such as https://example.netlify.app. */
  origin: string;
}

export interface Resolved extends JobInput {
  /** The library item the file came from, when it has one. */
  item?: Item;
}

const KIND_WORDS: Record<MediaKind, string> = { image: "an image", video: "a video", audio: "an audio file", document: "a document" };

/**
 * Finds the file someone means. It can be a library ID ("img_…", or "img_…#2" for the second
 * picture), a link to a file on this site, or any public link.
 */
export async function resolveInput(caller: Caller, reference: string, allowed: MediaKind[]): Promise<Resolved> {
  const found = await find(caller, reference.trim());
  const as = kindOf(found.file.mime);
  if (!allowed.includes(as)) {
    throw new UserError(`${reference} is ${KIND_WORDS[as]}, but this needs ${allowed.map((kind) => KIND_WORDS[kind]).join(" or ")}.`);
  }
  return { ...found, as };
}

export const resolveInputs = (caller: Caller, references: string[] | undefined, allowed: MediaKind[]): Promise<Resolved[]> =>
  Promise.all((references ?? []).map((reference) => resolveInput(caller, reference, allowed)));

async function find(caller: Caller, reference: string): Promise<{ file: MediaFile; item?: Item }> {
  const [id = "", position] = reference.split("#");
  if (isItemId(id)) {
    const item = await readItem(caller.uid, id);
    if (!item) throw new UserError(`There is no ${id} in the library.`, "Use list_generations to see what is there.");
    if (item.status === "queued" || item.status === "working") throw new UserError(`${id} isn't finished yet.`, "Wait for it with get_generation, then try again.");
    const file = item.files[Number(position ?? 1) - 1];
    if (!file) throw new UserError(`${reference} has no file to use.`);
    return { file, item };
  }

  if (reference.startsWith(`${caller.origin}/media/`)) {
    const mediaId = /\/media\/([0-9a-z]{26})/.exec(reference)?.[1] ?? "";
    const entry = MEDIA_ID.test(mediaId) ? await mediaStore().getMetadata(`${mediaId}/0`) : null;
    if (!entry) throw new UserError("That file is no longer stored here.");
    const { mime, size, name } = entry.metadata as unknown as PartInfo;
    return { file: { id: mediaId, mime, size, name } };
  }

  const { bytes, mime, name } = await fetchPublic(reference, LINK_LIMIT);
  const item = await addUpload(caller.uid, bytes, mime, name);
  return { file: item.files[0]!, item };
}

/** Adds a file to the library. Its type comes from its contents, not from what the sender says. */
export async function addUpload(uid: string, bytes: Uint8Array<ArrayBuffer>, claimed: string, name: string): Promise<Item> {
  const mime = checkType(bytes, claimed);
  return addUploaded(uid, await saveMedia(bytes, mime, safeName(name, mime)));
}

export async function addUploaded(uid: string, file: MediaFile): Promise<Item> {
  const item = newItem("upload", { prompt: "", title: file.name, settings: {}, status: "done", files: [file] });
  await createItem(uid, item);
  return item;
}

export function checkType(start: Uint8Array, claimed: string): string {
  const real = sniff(start);
  if (real) return real;
  const mime = cleanMime(claimed);
  // Text has no signature, so accept it only when it really is text.
  const isText = ["text/plain", "text/csv", "application/json"].includes(mime) && !start.subarray(0, 4096).includes(0);
  if (isText && !/^\s*<(!doctype|html|svg|script|\?xml)/i.test(Buffer.from(start.subarray(0, 300)).toString("utf8"))) return mime;
  throw new UserError("That file type isn't supported.", "Use PNG, JPEG, WebP, GIF, HEIC, MP4, MOV, WebM, MP3, WAV, M4A, OGG, FLAC, PDF, CSV or text.");
}
