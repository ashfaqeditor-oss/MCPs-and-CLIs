import { inSeconds, randomBytes, seal, sha256, toBase64Url, unseal } from "../crypto.ts";
import { describeError, explain } from "../errors.ts";
import { askForTokens, type GoogleClient, permissions, projectOf, readApp, readIdentity } from "../google/account.ts";
import { findRefusal, isApiOff, lacksPermission } from "../google/gemini.ts";
import type { PageLink } from "../pages.ts";
import type { SignInRequest } from "./connect.ts";

// The trip to Google and back. Both the setup page and the connect page send people on it.

export const GOOGLE_SIGN_IN = "https://accounts.google.com";
const COOKIE = "__Host-google";
const MINUTES = 20;

export const callbackUrl = (origin: string): string => `${origin}/google/callback`;

/** Trusted HTML, shown under the buttons that lead to Google. */
export const GOOGLE_WARNING =
  "Google will say that it hasn't verified this app. That's normal, because the app is your own. Choose <b>Continue</b>, or <b>Advanced</b> and then <b>Go to</b> your app's name.";

export const turnOnApi = (clientId: string): PageLink => ({
  href: `https://console.cloud.google.com/apis/library/generativelanguage.googleapis.com?project=${projectOf(clientId)}`,
  text: "Turn on the Gemini API",
});

/** What to do once the person is back. */
export type Errand = ({ for: "setup"; code: string } & GoogleClient) | { for: "connect"; wanted: SignInRequest };

/** Kept in the person's browser while they are at Google, sealed so that only this site can read it. */
interface Trip {
  errand: Errand;
  wide: boolean;
  verifier: string;
  state: string;
}

export interface Visitor {
  sub: string;
  email: string;
  refreshToken: string;
}

export interface Problem {
  message: string;
  /** What has to change before another try can work, if anything. */
  about?: "secret" | "api" | "permission";
}

export interface Return {
  errand: Errand;
  wide: boolean;
  result: Visitor | Problem;
}

export const isProblem = (result: Visitor | Problem): result is Problem => "message" in result;

export async function leaveForGoogle(url: URL, clientId: string, errand: Errand, wide: boolean): Promise<Response> {
  const trip: Trip = { errand, wide, verifier: toBase64Url(randomBytes(32)), state: toBase64Url(randomBytes(24)) };
  const google = new URL("/o/oauth2/v2/auth", GOOGLE_SIGN_IN);
  google.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUrl(url.origin),
    response_type: "code",
    scope: ["openid", "email", ...permissions(wide)].join(" "),
    // Google gives a lasting sign-in only when asked for offline access and for consent.
    access_type: "offline",
    prompt: "select_account consent",
    state: trip.state,
    code_challenge: toBase64Url(await sha256(trip.verifier)),
    code_challenge_method: "S256",
  }).toString();
  const sealed = await seal("trip", { ...trip, exp: inSeconds(MINUTES * 60) });
  return new Response(null, {
    status: 303,
    headers: { Location: google.href, "Set-Cookie": cookie(COOKIE, sealed, MINUTES), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

/** Reads what Google sent back. Returns null when the trip didn't start in this browser. */
export async function returnFromGoogle(request: Request, url: URL): Promise<Return | null> {
  const trip = await readCookie<Trip>(request, COOKIE, "trip");
  if (!trip || url.searchParams.get("state") !== trip.state) return null;
  const { errand, wide } = trip;
  return { errand, wide, result: await arrive(url, trip).catch((error) => ({ message: explain(describeError(error)) })) };
}

export const forgetTrip = (): string => cookie(COOKIE, "", 0);

async function arrive(url: URL, { errand, wide, verifier }: Trip): Promise<Visitor | Problem> {
  const code = url.searchParams.get("code");
  if (!code) {
    const reason = url.searchParams.get("error");
    return { message: reason === "access_denied" ? "The Google sign-in was cancelled." : `Google stopped the sign-in: ${reason ?? "no reason given"}.` };
  }

  const client = errand.for === "setup" ? errand : await readApp();
  if (!client) return { message: "This site's Google setup is gone." };
  const reply = await askForTokens(client, { grant_type: "authorization_code", code, redirect_uri: callbackUrl(url.origin), code_verifier: verifier });
  if (reply.error === "invalid_client") return { about: "secret", message: "Google didn't accept the client secret. Copy it again from Google." };
  const { access_token, refresh_token, id_token, scope } = reply;
  const person = readIdentity(id_token ?? "", client.clientId);
  if (!access_token || !refresh_token || !person) {
    return { message: `Google didn't finish the sign-in: ${reply.error_description ?? reply.error ?? "part of its answer was missing"}. Try again.` };
  }

  // People can untick a permission on Google's page and still go on.
  const granted = scope?.split(" ");
  if (granted && !permissions(wide).every((permission) => granted.includes(permission))) {
    return { message: "A permission wasn't ticked on Google's page. Try again, and tick every box there." };
  }

  const refusal = await findRefusal(async () => access_token);
  if (refusal && isApiOff(refusal)) return { about: "api", message: "The Gemini API is turned off in your Google project. Turn it on, wait a minute, then try again." };
  if (refusal && lacksPermission(refusal) && !wide) {
    return {
      about: "permission",
      message:
        "Google needs one more permission for this, and it's a broad one: managing your Google Cloud data. This site only uses it to make videos and images. Choose the button again if you agree.",
    };
  }
  if (refusal) return { message: `Google's Gemini API doesn't accept this sign-in: ${refusal.detail}` };
  return { ...person, refreshToken: refresh_token };
}

// ---------------------------------------------------------------- cookies

export const cookie = (name: string, value: string, minutes: number): string =>
  `${name}=${value}; Path=/; Max-Age=${minutes * 60}; HttpOnly; Secure; SameSite=Lax`;

export async function readCookie<T extends object>(request: Request, name: string, purpose: string): Promise<T | null> {
  const value = new RegExp(`(?:^|; )${name}=([\\w-]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  return value ? unseal<T>(purpose, value) : null;
}
