export type MediaKind = "image" | "video" | "file";

/**
 * Everything the server will store and serve, by MIME type. SVG and HTML are left out on purpose:
 * they can run scripts when opened from a link.
 */
const TYPES: Record<string, { kind: MediaKind; ext: string }> = {
  "image/png": { kind: "image", ext: "png" },
  "image/jpeg": { kind: "image", ext: "jpg" },
  "image/webp": { kind: "image", ext: "webp" },
  "image/gif": { kind: "image", ext: "gif" },
  "image/heic": { kind: "image", ext: "heic" },
  "video/mp4": { kind: "video", ext: "mp4" },
  "video/quicktime": { kind: "video", ext: "mov" },
  "video/webm": { kind: "video", ext: "webm" },
  // For a result in a format this list doesn't know. It can still be downloaded.
  "application/octet-stream": { kind: "file", ext: "bin" },
};

const ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "image/heif": "image/heic",
  "video/mov": "video/quicktime",
};

export function cleanMime(mime: string): string {
  const plain = (mime.split(";")[0] ?? "").trim().toLowerCase();
  const known = ALIASES[plain] ?? plain;
  return known in TYPES ? known : "application/octet-stream";
}

export const kindOf = (mime: string): MediaKind => TYPES[cleanMime(mime)]!.kind;
export const extensionOf = (mime: string): string => TYPES[cleanMime(mime)]!.ext;

const starts = (bytes: Uint8Array, at: number, text: string): boolean =>
  text.split("").every((char, i) => bytes[at + i] === char.charCodeAt(0));

/** Recognizes a file by its first bytes, because names and headers can be wrong. */
export function sniff(bytes: Uint8Array): string | undefined {
  if (starts(bytes, 0, "\x89PNG")) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (starts(bytes, 0, "GIF8")) return "image/gif";
  if (starts(bytes, 0, "RIFF") && starts(bytes, 8, "WEBP")) return "image/webp";
  if (starts(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (/^(heic|heix|hevc|mif1|msf1|heim)$/.test(brand)) return "image/heic";
    if (brand === "qt  ") return "video/quicktime";
    return /^M4[AB] $/.test(brand) ? undefined : "video/mp4"; // M4A and M4B are sound only.
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  return undefined;
}

/** A name that is safe in a download header and on any computer. */
export function safeName(name: string, mime: string): string {
  const base = name
    .normalize("NFKC")
    .replace(/\.[a-z0-9]{1,5}$/i, "")
    .replace(/[^\p{L}\p{N} _-]+/gu, " ")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return `${base || "file"}.${extensionOf(mime)}`;
}
