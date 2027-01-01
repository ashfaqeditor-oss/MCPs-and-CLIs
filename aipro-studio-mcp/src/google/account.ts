import { fetch as longFetch } from "undici";
import { seal, unseal } from "../crypto.ts";
import { UserError } from "../errors.ts";
import { systemStore } from "../stores.ts";
import { GoogleError } from "./gemini.ts";
import { patient, tokenHost } from "./hosts.ts";

// Signing in with Google. The site's owner registers a Google client of their own once, and Google
// charges what is made here to the project that client belongs to.

/**
 * What the sign-in asks for. Google's own sample for the Gemini API needs only the first permission.
 * The second covers all of Google Cloud, so it is asked for only when Google won't work without it.
 * https://ai.google.dev/gemini-api/docs/oauth
 */
const GEMINI = "https://www.googleapis.com/auth/generative-language.retriever";
const ALL_OF_CLOUD = "https://www.googleapis.com/auth/cloud-platform";
export const permissions = (wide: boolean): string[] => (wide ? [GEMINI, ALL_OF_CLOUD] : [GEMINI]);

export interface GoogleClient {
  clientId: string;
  clientSecret: string;
}

/** What the setup page saved: the site's Google client, and the one account that may connect. */
export interface GoogleApp extends GoogleClient {
  /** Google's permanent number for the owner's account. Their address can change, this can't. */
  owner: string;
  wide: boolean;
  /** Fingerprint of the setup code that was used, so that it works only once. */
  usedCode: string;
}

export async function readApp(): Promise<GoogleApp | null> {
  const sealed = await systemStore().get("google", { type: "text" });
  return sealed ? unseal<GoogleApp>("google-app", sealed) : null;
}

export async function saveApp(app: GoogleApp): Promise<void> {
  await systemStore().set("google", await seal("google-app", app));
}

/** Client IDs start with the number of their project, which makes exact links possible. */
export const projectOf = (clientId: string): string => /^\d+/.exec(clientId)?.[0] ?? "";

// ---------------------------------------------------------------- tokens

interface TokenReply {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/** Calls Google's token endpoint, for a first sign-in or a renewal. */
export async function askForTokens({ clientId, clientSecret }: GoogleClient, fields: Record<string, string>): Promise<TokenReply> {
  try {
    const response = await longFetch(`${tokenHost()}/token`, {
      method: "POST",
      dispatcher: patient,
      signal: AbortSignal.timeout(20_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...fields, client_id: clientId, client_secret: clientSecret }).toString(),
    });
    if (response.status < 500 && response.status !== 429) return (await response.json()) as TokenReply;
  } catch {
    // No connection, or not an answer from Google. Like a busy service, that is worth another try later.
  }
  throw new GoogleError(503, "SERVICE_UNAVAILABLE", "its sign-in service didn't answer", "Try again in a minute.");
}

/** Gives an access token for Google's API. Pass true to get a new one, because Google refused the last. */
export type TokenSource = (fresh?: boolean) => Promise<string>;

/** Access tokens last an hour. Keeping them in memory saves a request on every call. */
const known = new Map<string, { token: string; until: number }>();

export const tokensFrom =
  (refreshToken: string): TokenSource =>
  async (fresh = false) => {
    const last = known.get(refreshToken);
    if (last && !fresh && Date.now() < last.until) return last.token;

    const app = await readApp();
    const reply: TokenReply = app ? await askForTokens(app, { grant_type: "refresh_token", refresh_token: refreshToken }) : {};
    if (!reply.access_token) {
      known.delete(refreshToken);
      throw new UserError(
        "Your Google sign-in has ended.",
        "Disconnect this connector in your chat app, then connect it again. If this happens every week, your Google app isn't published yet: choose Publish app at console.cloud.google.com/auth/audience.",
      );
    }
    known.set(refreshToken, { token: reply.access_token, until: Date.now() + ((reply.expires_in ?? 3600) - 120) * 1000 });
    return reply.access_token;
  };

/** Who signed in. The token comes straight from Google over an encrypted connection, so its signature needs no check. */
export function readIdentity(idToken: string, clientId: string): { sub: string; email: string } | null {
  try {
    const { sub, email, aud } = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof sub === "string" && sub && aud === clientId ? { sub, email: typeof email === "string" ? email : "your account" } : null;
  } catch {
    return null;
  }
}
