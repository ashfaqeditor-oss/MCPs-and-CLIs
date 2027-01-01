export type MediaKind = "image" | "video" | "audio" | "document";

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
  "audio/mpeg": { kind: "audio", ext: "mp3" },
  "audio/wav": { kind: "audio", ext: "wav" },
  "audio/mp4": { kind: "audio", ext: "m4a" },
  "audio/ogg": { kind: "audio", ext: "ogg" },
  "audio/flac": { kind: "audio", ext: "flac" },
  "application/pdf": { kind: "document", ext: "pdf" },
  "text/csv": { kind: "document", ext: "csv" },
  "text/plain": { kind: "document", ext: "txt" },
  "application/json": { kind: "document", ext: "json" },
  "application/zip": { kind: "document", ext: "zip" },
  "application/octet-stream": { kind: "document", ext: "bin" },
};

const ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
  "image/heif": "image/heic",
  "video/mov": "video/quicktime",
  "audio/mp3": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/x-m4a": "audio/mp4",
  "audio/ogg_opus": "audio/ogg",
  "audio/x-flac": "audio/flac",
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
  if (starts(bytes, 0, "RIFF") && starts(bytes, 8, "WAVE")) return "audio/wav";
  if (starts(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (/^(heic|heix|hevc|mif1|msf1|heim)$/.test(brand)) return "image/heic";
    if (brand === "qt  ") return "video/quicktime";
    if (/^M4[AB] $/.test(brand)) return "audio/mp4";
    return "video/mp4";
  }
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  if (starts(bytes, 0, "OggS")) return "audio/ogg";
  if (starts(bytes, 0, "fLaC")) return "audio/flac";
  if (starts(bytes, 0, "ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe6) === 0xe2)) return "audio/mpeg";
  if (starts(bytes, 0, "%PDF-")) return "application/pdf";
  if (starts(bytes, 0, "PK\x03\x04")) return "application/zip";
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
