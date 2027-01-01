import { setTimeout as pause } from "node:timers/promises";
import type { MediaKind } from "./filetypes.ts";
import type { ContentPart } from "./google/gemini.ts";
import { newestFirstKey } from "./ids.ts";
import type { MediaFile } from "./media.ts";
import { libraryStore } from "./stores.ts";

export type ItemKind = "image" | "video" | "music" | "speech" | "upload" | "colab";

export type Status = "queued" | "working" | "done" | "failed";

/** One entry in someone's library: a generation, an upload or a notebook run. */
export interface Item {
  id: string;
  kind: ItemKind;
  status: Status;
  prompt: string;
  /** What to call it in lists and file names. */
  title: string;
  model?: string;
  /** Shown to the person, such as { length: "8 s", shape: "16:9" }. */
  settings: Record<string, string>;
  createdAt: number;
  updatedAt: number;
  files: MediaFile[];
  /** Lyrics, notes from the model, or notebook output. */
  text?: string;
  error?: { message: string; hint?: string };
  /** The item this one edits, extends or upscales. */
  from?: string;
  /** Google's ID for the finished generation, so a later edit can build on it. */
  googleId?: string;
  /** Length in seconds, when known. */
  seconds?: number;
  /** What the worker has to do. Removed once it is finished. */
  job?: Job;
  /** Which worker is on it, and when it last checked in. */
  worker?: { id: string; seenAt: number };
}

export const isFinished = (item: Item): boolean => item.status === "done" || item.status === "failed";

export type Job = GenerateJob | ColabJob;

export interface GenerateJob {
  type: "generate";
  /** The request for Google. `input` holds the text; the files below are put in front of it. */
  body: { model: string; input: ContentPart[] } & Record<string, unknown>;
  /** Files to attach, in the order the prompt refers to them. */
  inputs: JobInput[];
  /** An earlier generation to continue, and the file to send instead if Google no longer has it. */
  continues?: { googleId: string; fallback: JobInput };
  /** One entry per request to Google: several when more than one image was asked for. */
  runs: Run[];
}

export interface Run {
  /** Set just before the request goes out. Without an ID, sending again could charge twice. */
  sentAt?: number;
  /** Google's ID. Saved as soon as Google accepts the request, so the work can be picked up again. */
  googleId?: string;
}

export interface JobInput {
  file: MediaFile;
  as: MediaKind;
}

export interface ColabJob {
  type: "colab";
  code: string;
  /** "NONE" for a plain machine, or a GPU or TPU name. Empty when any running machine will do. */
  accelerator?: string;
  /** Python state is shared between runs in the same session. */
  session: string;
  inputs: { file: MediaFile; path: string }[];
  /** Paths or patterns to copy back when the code has finished. */
  outputs: string[];
  /** Fixed IDs let a second worker rejoin the same machine and the same run instead of starting over. */
  requestId: string;
  executionId: string;
  runtime?: string;
  prepared?: boolean;
}

const PREFIX: Record<ItemKind, string> = {
  image: "img",
  video: "vid",
  music: "mus",
  speech: "voc",
  upload: "upl",
  colab: "run",
};
const KINDS = Object.fromEntries(Object.entries(PREFIX).map(([kind, prefix]) => [prefix, kind])) as Record<string, ItemKind>;

const ID = /^(img|vid|mus|voc|upl|run)_([0-9a-z]{14})$/;

export const isItemId = (text: string): boolean => ID.test(text);

/** Keys start with the time so a listing comes back newest first, and end with the kind so it can be filtered without opening records. */
function keyFor(uid: string, id: string): string | null {
  const match = ID.exec(id);
  return match ? `${uid}/${match[2]}.${match[1]}` : null;
}

export function newItem(kind: ItemKind, fields: Pick<Item, "prompt" | "title" | "settings"> & Partial<Item>): Item {
  const now = Date.now();
  return { id: `${PREFIX[kind]}_${newestFirstKey(now)}`, kind, status: "queued", createdAt: now, updatedAt: now, files: [], ...fields };
}

export async function createItem(uid: string, item: Item): Promise<void> {
  await libraryStore().setJSON(keyFor(uid, item.id)!, item, { onlyIfNew: true });
}

export async function readItem(uid: string, id: string): Promise<Item | null> {
  const key = keyFor(uid, id);
  return key ? ((await libraryStore().get(key, { type: "json" })) as Item | null) : null;
}

/**
 * Changes a record safely when two functions touch it at once: the change is re-applied to the
 * newest version until it sticks. `change` returns null to leave the record alone.
 */
export async function updateItem(uid: string, id: string, change: (item: Item) => Item | null): Promise<Item | null> {
  const key = keyFor(uid, id);
  if (!key) return null;
  const store = libraryStore();
  for (let attempt = 0; attempt < 8; attempt++) {
    if (attempt) await pause(Math.random() * 40 * 2 ** attempt);
    const entry = await store.getWithMetadata(key, { type: "json" });
    if (!entry?.data) return null;
    const next = change(entry.data as Item);
    if (!next) return null;
    const saved = { ...next, updatedAt: Date.now() };
    const { modified } = await store.setJSON(key, saved, { onlyIfMatch: entry.etag });
    if (modified) return saved;
  }
  throw new Error(`Could not update ${id}: too many changes at once`);
}

export async function removeItem(uid: string, id: string): Promise<void> {
  const key = keyFor(uid, id);
  if (key) await libraryStore().delete(key);
}

export async function listItems(
  uid: string,
  options: { kinds?: ItemKind[]; limit: number; before?: string },
): Promise<{ items: Item[]; next?: string; total: number }> {
  const { blobs } = await libraryStore().list({ prefix: `${uid}/` });
  const wanted = options.kinds?.map((kind) => PREFIX[kind]);
  const keys = blobs
    .map(({ key }) => key)
    .filter((key) => !wanted || wanted.includes(key.slice(key.lastIndexOf(".") + 1)))
    .sort();
  const start = options.before ? keys.findIndex((key) => key > (keyFor(uid, options.before!) ?? "")) : 0;
  const page = start < 0 ? [] : keys.slice(start, start + options.limit);
  const records = await Promise.all(page.map((key) => libraryStore().get(key, { type: "json" }) as Promise<Item | null>));
  const items = records.filter((item): item is Item => item !== null);
  const more = start >= 0 && start + options.limit < keys.length;
  return { items, total: keys.length, next: more ? items.at(-1)?.id : undefined };
}

export const kindOfId = (id: string): ItemKind | undefined => KINDS[id.slice(0, 3)];
