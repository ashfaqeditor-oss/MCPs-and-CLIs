// Base32 without i, l, o and u, so IDs are easy to read back and safe in URLs.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const MAX_TIME = 2 ** 45 - 1;

export function randomChars(length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => ALPHABET[byte & 31]).join("");
}

/** A key that sorts newest first, so listing a user's library starts with their latest work. */
export function newestFirstKey(now = Date.now()): string {
  let rest = MAX_TIME - now;
  let stamp = "";
  for (let i = 0; i < 9; i++) {
    stamp = ALPHABET[rest % 32] + stamp;
    rest = Math.floor(rest / 32);
  }
  return stamp + randomChars(5);
}
