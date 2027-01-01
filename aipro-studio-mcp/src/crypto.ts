import { timingSafeEqual } from "node:crypto";
import { systemStore } from "./stores.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type Bytes = Uint8Array<ArrayBuffer>;

export const utf8 = (text: string): Bytes => encoder.encode(text) as Bytes;

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function fromBase64Url(text: string): Bytes {
  return new Uint8Array(Buffer.from(text, "base64url"));
}

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

export async function sha256(text: string): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(text)));
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** Compares secrets without giving away how much of a guess was right. */
export function same(given: string, expected: string): boolean {
  const a = utf8(given);
  const b = utf8(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

let secret: Promise<Bytes> | undefined;

/**
 * One random secret per site. It is created on first use and kept in Netlify Blobs, so nobody has
 * to generate it, copy it or put it in an environment variable.
 */
export function siteSecret(): Promise<Bytes> {
  secret ??= loadSecret().catch((error) => {
    secret = undefined;
    throw error;
  });
  return secret;
}

async function loadSecret(): Promise<Bytes> {
  const store = systemStore();
  const existing = await store.get("secret", { type: "text" });
  if (existing) return fromBase64Url(existing);
  await store.set("secret", toBase64Url(randomBytes(32)), { onlyIfNew: true });
  // Read it back: another instance may have created it first.
  const stored = await store.get("secret", { type: "text" });
  if (!stored) throw new Error("Could not create the site secret");
  return fromBase64Url(stored);
}

/** Only for tests, which start each case with empty storage. */
export function forgetSecret(): void {
  secret = undefined;
}

async function aesKey(purpose: string, from: Bytes): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", from, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`aipro-studio/${purpose}/v2`) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Encrypts a value so that only this site can read or change it. Each purpose has its own key, so a
 * token made for one job is useless for another. Add `exp` (unix seconds) to make it expire.
 */
export async function seal(purpose: string, value: object, from?: Bytes): Promise<string> {
  const key = await aesKey(purpose, from ?? (await siteSecret()));
  const iv = randomBytes(12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, utf8(JSON.stringify(value))));
  const out = new Uint8Array(iv.length + sealed.length);
  out.set(iv);
  out.set(sealed, iv.length);
  return toBase64Url(out);
}

/** Opens a sealed value. Returns null if it was changed, made for another purpose, or has expired. */
export async function unseal<T extends object>(purpose: string, text: string, from?: Bytes): Promise<T | null> {
  const key = await aesKey(purpose, from ?? (await siteSecret()));
  let value: T & { exp?: number };
  try {
    const bytes = fromBase64Url(text);
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12));
    value = JSON.parse(decoder.decode(plain));
  } catch {
    return null;
  }
  if (typeof value.exp === "number" && value.exp * 1000 <= Date.now()) return null;
  return value;
}

/** A keyed fingerprint: stable for this site, meaningless anywhere else. */
export async function fingerprint(purpose: string, text: string): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", await siteSecret(), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8(`${purpose}:${text}`)));
}

export const inSeconds = (seconds: number): number => Math.floor(Date.now() / 1000) + seconds;
