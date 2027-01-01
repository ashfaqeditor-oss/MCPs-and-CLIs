import type { Item } from "./library.ts";
import { type MediaFile, mediaUrl } from "./media.ts";
import { kindOf } from "./filetypes.ts";

export interface FileView {
  url: string;
  download: string;
  /** A smaller copy of an image, for showing on screen. */
  preview?: string;
  kind: string;
  mime: string;
  name: string;
  size: number;
}

/** What the chat and the player get to see of a library item. */
export interface ItemView {
  id: string;
  kind: Item["kind"];
  status: Item["status"];
  title: string;
  prompt: string;
  model?: string;
  settings: Record<string, string>;
  created: string;
  files: FileView[];
  text?: string;
  error?: { message: string; hint?: string };
  from?: string;
}

export const previewUrl = (origin: string, file: MediaFile, options: string): string =>
  `${origin}/.netlify/images?url=${encodeURIComponent(mediaUrl("", file))}&${options}`;

export function viewFile(origin: string, file: MediaFile): FileView {
  const url = mediaUrl(origin, file);
  const kind = kindOf(file.mime);
  return {
    url,
    download: `${url}?download=1`,
    ...(kind === "image" && { preview: previewUrl(origin, file, "w=1280&q=80") }),
    kind,
    mime: file.mime,
    name: file.name,
    size: file.size,
  };
}

export function viewItem(origin: string, item: Item): ItemView {
  const { id, kind, status, title, prompt, model, settings, text, error, from } = item;
  return {
    id,
    kind,
    status,
    title,
    prompt,
    model,
    settings,
    created: new Date(item.createdAt).toISOString(),
    files: item.files.map((file) => viewFile(origin, file)),
    text,
    error,
    from,
  };
}
