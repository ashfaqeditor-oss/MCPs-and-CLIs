import { findClient, isTrustedRedirect, redirectMatches } from "../clients.ts";
import { inSeconds, seal, unseal } from "../crypto.ts";
import { readApp } from "../google/account.ts";
import { escapeHtml, readForm } from "../http.ts";
import { MCP_PATH } from "../oauth.ts";
import { BUSY_BUTTON, page, problemBox, problemPage } from "../pages.ts";
import { clearOldCodes, createCode, userIdFor } from "../session.ts";
import { cookie, GOOGLE_SIGN_IN, GOOGLE_WARNING, isProblem, leaveForGoogle, type Problem, readCookie, turnOnApi, type Visitor } from "./trip.ts";

// The page people see when they choose Connect in their chat app.

/** What the app asked for. Travels through the page sealed, so it can't be edited. */
export interface SignInRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  state?: string;
}

/** Someone who set up the site a moment ago doesn't have to go to Google again to connect. */
const JUST_SIGNED_IN = "__Host-owner";
export const REMEMBER_MINUTES = 30;
export const rememberVisitor = async (visitor: Visitor): Promise<string> =>
  cookie(JUST_SIGNED_IN, await seal("visitor", { ...visitor, exp: inSeconds(REMEMBER_MINUTES * 60) }), REMEMBER_MINUTES);

async function knownOwner(request: Request, owner: string): Promise<Visitor | null> {
  const visitor = await readCookie<Visitor>(request, JUST_SIGNED_IN, "visitor");
  return visitor?.sub === owner ? visitor : null;
}

export async function showConnect(request: Request, url: URL): Promise<Response> {
  const ask = url.searchParams;
  const client = await findClient(ask.get("client_id") ?? "");
  const redirectUri = ask.get("redirect_uri") ?? "";
  // Until both are known to be good, never send the browser anywhere.
  if (!client) return problemPage("This app isn't registered here.", "Remove the connector in your chat app and add it again.");
  if (!isTrustedRedirect(redirectUri) || !redirectMatches(client.redirectUris, redirectUri)) {
    return problemPage("This sign-in link isn't valid.", "It would send you to an address that this site doesn't know. Start again from your chat app.");
  }

  const state = ask.get("state") ?? undefined;
  const challenge = ask.get("code_challenge") ?? "";
  const resource = ask.get("resource");
  if (ask.get("response_type") !== "code") return sendBack(url, redirectUri, { error: "unsupported_response_type", state });
  if (ask.get("code_challenge_method") !== "S256" || !/^[\w-]{43}$/.test(challenge)) {
    return sendBack(url, redirectUri, { error: "invalid_request", error_description: "PKCE with S256 is required", state });
  }
  if (resource && resource.replace(/\/$/, "") !== `${url.origin}${MCP_PATH}`) return sendBack(url, redirectUri, { error: "invalid_target", state });

  const app = await readApp();
  if (!app) return notSetUp();
  return connectPage({ clientId: client.id, clientName: client.name, redirectUri, challenge, state }, { visitor: await knownOwner(request, app.owner) });
}

const notSetUp = (): Response => problemPage("This site isn't set up yet.", "Its owner has to open the setup link first. After that, choose Connect again in your chat app.", 503);

async function connectPage(wanted: SignInRequest, { visitor, problem }: { visitor?: Visitor | null; problem?: Problem } = {}): Promise<Response> {
  const name = escapeHtml(wanted.clientName);
  const target = new URL(wanted.redirectUri);
  const isWeb = target.protocol.startsWith("http");
  const place = escapeHtml(isWeb ? target.host : wanted.clientName);
  const link = problem?.about === "api" ? turnOnApi((await readApp())?.clientId ?? "") : undefined;
  return page({
    title: `Connect to ${wanted.clientName}`,
    status: problem ? 400 : 200,
    // Browsers check form targets again after every redirect, so the app's address has to be listed too.
    formTargets: [GOOGLE_SIGN_IN, isWeb ? target.origin : target.protocol],
    script: BUSY_BUTTON,
    body: `
      <h1>Connect Google's video and image tools to ${name}</h1>
      <p>${name} can then make and edit videos and images for you with Google's models.</p>
      ${problemBox(problem?.message, link)}
      <form method="post" action="/oauth/authorize">
        <input type="hidden" name="request" value="${await seal("authorize", { ...wanted, exp: inSeconds(60 * 60) })}">
        ${problem?.about === "permission" ? `<input type="hidden" name="wide" value="1">` : ""}
        ${visitor ? `<input type="hidden" name="known" value="1">` : ""}
        <button type="submit">${visitor ? `Continue as ${escapeHtml(visitor.email)}` : "Continue with Google"}</button>
      </form>
      ${visitor ? "" : `<p class="note">Use the Google account that set up this site. ${GOOGLE_WARNING}</p>`}
      <p class="note">Google charges what you make to your own Google project, about $0.56 for an 8-second video.</p>
      <p class="note">Your Google sign-in is stored encrypted in ${name}'s connection, not on this site. ${visitor ? "Next you go back to" : "After Google, you go back to"} ${place}.</p>`,
  });
}

export async function startConnect(request: Request, url: URL): Promise<Response> {
  const form = await readForm(request);
  const wanted = await unseal<SignInRequest>("authorize", form.get("request") ?? "");
  if (!wanted) return problemPage("This page was open for too long.", "Start again from your chat app.");
  // Only the button on this site's own page counts as a yes. Another site could send this form too.
  if (!["same-origin", null].includes(request.headers.get("sec-fetch-site"))) return problemPage("This sign-in didn't start here.", "Start again from your chat app.", 403);

  const app = await readApp();
  if (!app) return notSetUp();
  const visitor = form.has("known") ? await knownOwner(request, app.owner) : null;
  if (!visitor) return leaveForGoogle(url, app.clientId, { for: "connect", wanted }, app.wide || form.has("wide"));
  const response = await giveAccess(url, wanted, visitor);
  // Good for one connection only. If Google has ended that sign-in since, the next try goes to Google.
  response.headers.append("Set-Cookie", cookie(JUST_SIGNED_IN, "", 0));
  return response;
}

export async function finishConnect(url: URL, wanted: SignInRequest, result: Visitor | Problem): Promise<Response> {
  const app = await readApp();
  if (!app) return notSetUp();
  if (isProblem(result)) {
    if (result.about !== "secret") return connectPage(wanted, { problem: result });
    return problemPage("Google no longer accepts this site's setup.", "Its owner has to save a new SETUP_CODE in Netlify, deploy the site again and open the setup link.", 503);
  }
  if (result.sub !== app.owner) {
    return connectPage(wanted, { problem: { message: `${result.email} isn't the Google account that set up this site. Choose the button again and pick the right account.` } });
  }
  return giveAccess(url, wanted, result);
}

async function giveAccess(url: URL, { clientId, clientName, redirectUri, challenge, state }: SignInRequest, visitor: Visitor): Promise<Response> {
  await clearOldCodes();
  const session = { uid: await userIdFor(visitor.sub), email: visitor.email, refreshToken: visitor.refreshToken, client: clientName, clientId };
  return sendBack(url, redirectUri, { code: await createCode({ redirectUri, challenge, session }), state });
}

function sendBack(url: URL, redirectUri: string, values: Record<string, string | undefined>): Response {
  const target = new URL(redirectUri);
  for (const [name, value] of Object.entries({ ...values, iss: url.origin })) if (value !== undefined) target.searchParams.set(name, value);
  return new Response(null, { status: 303, headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}
