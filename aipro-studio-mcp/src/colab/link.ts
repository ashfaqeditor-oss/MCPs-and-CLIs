import { fetch as longFetch } from "undici";
import { fingerprint, fromBase64Url, inSeconds, seal, toBase64Url, unseal } from "../crypto.ts";
import { UserError } from "../errors.ts";
import { patient, tokenHost } from "../google/hosts.ts";
import { colabStore } from "../stores.ts";

export const COLAB_SCOPE = "https://www.googleapis.com/auth/colaboratory";

/** The Google sign-in a person has linked for Colab. */
export interface ColabLink {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  linkedAt: number;
}

/** Whose library a link page belongs to, and the key that locks their Colab sign-in. */
export interface LinkTicket {
  uid: string;
  lock: string;
}

/**
 * The stored sign-in is locked with a key made from the person's Gemini key. The server never keeps
 * that key, so the stored data is useless on its own.
 */
const lockFor = async (geminiKey: string): Promise<string> => toBase64Url(await fingerprint("colab-lock", geminiKey));

export async function linkTicket(uid: string, geminiKey: string): Promise<string> {
  return seal("colab-ticket", { uid, lock: await lockFor(geminiKey), exp: inSeconds(60 * 60) });
}

export const openLinkTicket = (text: string): Promise<LinkTicket | null> => unseal<LinkTicket>("colab-ticket", text);

export async function saveLink({ uid, lock }: LinkTicket, link: ColabLink): Promise<void> {
  tokens.delete(uid);
  await colabStore().set(uid, await seal("colab", link, fromBase64Url(lock)));
}

export async function readLink({ uid, lock }: LinkTicket): Promise<ColabLink | null> {
  const sealed = await colabStore().get(uid, { type: "text" });
  return sealed ? unseal<ColabLink>("colab", sealed, fromBase64Url(lock)) : null;
}

export async function removeLink(uid: string): Promise<void> {
  tokens.delete(uid);
  await colabStore().delete(uid);
}

export const readLinkWithKey = async (uid: string, geminiKey: string): Promise<ColabLink | null> =>
  readLink({ uid, lock: await lockFor(geminiKey) });

interface GoogleTokens {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

/** Calls Google's token endpoint, for a first sign-in or a refresh. */
export async function askForTokens(fields: Record<string, string>): Promise<GoogleTokens> {
  const response = await longFetch(`${tokenHost()}/token`, {
    method: "POST",
    dispatcher: patient,
    signal: AbortSignal.timeout(20_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return (await response.json().catch(() => ({ error: `HTTP ${response.status}` }))) as GoogleTokens;
}

/** Gives a Google access token. Asks for a new one when `fresh` is set, because the last one was refused. */
export type TokenSource = (fresh?: boolean) => Promise<string>;

export const colabUser = (uid: string, geminiKey: string): TokenSource => (fresh) => colabToken(uid, geminiKey, fresh);

/** For the first call after signing in, when there is a token but nothing to renew it with yet. */
export const unlockedToken = (token: string): TokenSource => async () => token;

/** Access tokens last an hour. Keeping them in memory saves a request on every call. */
const tokens = new Map<string, { value: string; until: number }>();

export async function colabToken(uid: string, geminiKey: string, fresh = false): Promise<string> {
  const known = tokens.get(uid);
  if (known && !fresh && known.until > Date.now()) return known.value;
  const link = await readLinkWithKey(uid, geminiKey);
  if (!link) throw new UserError("Google Colab isn't linked yet.", "Use connect_colab to link it. It only takes a few minutes, once.");
  const reply = await askForTokens({
    grant_type: "refresh_token",
    refresh_token: link.refreshToken,
    client_id: link.clientId,
    client_secret: link.clientSecret,
  });
  if (!reply.access_token) {
    throw new UserError(
      `Google didn't renew the Colab sign-in: ${reply.error_description ?? reply.error ?? "no reason given"}.`,
      "Use connect_colab to sign in again. To avoid this every week, set the Google app's publishing status to “In production”.",
    );
  }
  tokens.set(uid, { value: reply.access_token, until: Date.now() + ((reply.expires_in ?? 3600) - 120) * 1000 });
  return reply.access_token;
}
