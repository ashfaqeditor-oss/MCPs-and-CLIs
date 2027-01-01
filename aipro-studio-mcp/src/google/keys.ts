import { UserError } from "../errors.ts";
import { checkKey, GoogleError } from "./gemini.ts";

/** Cleans up a pasted key and proves it works. */
export async function acceptKey(pasted: string): Promise<string> {
  const key = pasted.trim().replace(/^["']|["']$/g, "");
  if (!key) throw new UserError("Paste your Gemini API key.");
  if (!/^[\x21-\x7e]{20,400}$/.test(key)) {
    throw new UserError("That doesn't look like a Gemini API key.", "Copy it again from Google AI Studio, with no spaces.");
  }
  try {
    await checkKey(key);
  } catch (error) {
    if (!(error instanceof GoogleError)) throw error;
    if (error.status >= 500) throw new UserError("Google didn't answer.", "Your key may be fine. Try again in a minute.");
    throw new UserError("Google didn't accept this key.", error.code === "API_KEY_INVALID" ? "Copy it again from Google AI Studio." : error.detail);
  }
  return key;
}
