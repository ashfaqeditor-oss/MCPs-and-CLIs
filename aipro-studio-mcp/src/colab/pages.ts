import { inSeconds, randomBytes, seal, sha256, toBase64Url, unseal } from "../crypto.ts";
import { describeError, explain, UserError } from "../errors.ts";
import { escapeHtml } from "../http.ts";
import { page, problemBox, problemPage } from "../pages.ts";
import { callColab } from "./api.ts";
import { askForTokens, COLAB_SCOPE, type LinkTicket, openLinkTicket, readLink, saveLink, unlockedToken } from "./link.ts";

const GOOGLE_SIGN_IN = "https://accounts.google.com";
const COOKIE = "__Host-colab";
const EXPIRED = ["This link has expired.", "Ask for a new one in your chat with “link Google Colab”."] as const;

/** Kept in the person's browser while they are at Google, sealed so only this site can read it. */
interface Trip extends LinkTicket {
  clientId: string;
  clientSecret: string;
  verifier: string;
  state: string;
}

export async function handleColabPages(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  if (route === "GET /colab/link") return showLink(url, url.searchParams.get("t") ?? "");
  if (route === "POST /colab/link") return goToGoogle(request, url);
  if (route === "GET /colab/callback") return comeBack(request, url);
  return problemPage("There's nothing here.", "Go back to your chat.", 404);
}

const callbackUrl = (url: URL): string => `${url.origin}/colab/callback`;

async function showLink(url: URL, ticketText: string, problem?: string): Promise<Response> {
  const ticket = await openLinkTicket(ticketText);
  if (!ticket) return problemPage(...EXPIRED);
  const known = await readLink(ticket);
  const hidden = `<input type="hidden" name="t" value="${escapeHtml(ticketText)}">`;
  const form = `
    <form method="post" action="/colab/link">
      ${hidden}
      <label for="id">Client ID</label>
      <input type="text" id="id" name="client_id" required autocomplete="off" spellcheck="false" placeholder="….apps.googleusercontent.com">
      <label for="secret">Client secret</label>
      <input type="password" id="secret" name="client_secret" required autocomplete="off">
      <button type="submit">Continue to Google</button>
    </form>`;
  const steps = `
    <p>Google only lets registered apps use Colab, so you register your own once. It's free and takes about five minutes.</p>
    <ol>
      <li><a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noreferrer">Turn on the Google Colab API</a>. Use any project, or make a new one.</li>
      <li><a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noreferrer">Set up the sign-in screen</a>. Any name will do. Choose External, then set the app to “In production” under Audience, or Google will ask you to sign in again every week.</li>
      <li><a href="https://console.cloud.google.com/auth/clients/create" target="_blank" rel="noreferrer">Create a client</a> of the type “Web application”, with this authorized redirect URI:<br><code>${escapeHtml(callbackUrl(url))}</code></li>
      <li>Copy the client ID and secret it shows into the boxes below.</li>
    </ol>
    ${form}`;
  const again = `
    <p>You've linked Colab before. Sign in again to renew it.</p>
    <form method="post" action="/colab/link">${hidden}<input type="hidden" name="again" value="1"><button type="submit">Continue to Google</button></form>
    <details><summary class="note">Use a different Google client</summary>${steps}</details>`;
  return page({
    title: "Link Google Colab",
    status: problem ? 400 : 200,
    formTargets: [GOOGLE_SIGN_IN],
    body: `
      <h1>Link Google Colab</h1>
      ${problemBox(problem)}
      ${known ? again : steps}
      <p class="note">Your chat will be able to start machines and run code in your Colab account. The sign-in is stored encrypted here and only works with your Gemini key. You can remove it any time in your Google account under third-party connections.</p>`,
  });
}

async function goToGoogle(request: Request, url: URL): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const ticketText = form.get("t") ?? "";
  const ticket = await openLinkTicket(ticketText);
  if (!ticket) return problemPage(...EXPIRED);

  const known = form.has("again") ? await readLink(ticket) : null;
  const clientId = known?.clientId ?? form.get("client_id")?.trim() ?? "";
  const clientSecret = known?.clientSecret ?? form.get("client_secret")?.trim() ?? "";
  if (!/^[\w-]+\.apps\.googleusercontent\.com$/.test(clientId)) return showLink(url, ticketText, "The client ID should end in .apps.googleusercontent.com.");
  if (!clientSecret) return showLink(url, ticketText, "Paste the client secret too.");

  const trip: Trip = { ...ticket, clientId, clientSecret, verifier: toBase64Url(randomBytes(32)), state: toBase64Url(randomBytes(24)) };
  const google = new URL("/o/oauth2/v2/auth", GOOGLE_SIGN_IN);
  google.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUrl(url),
    response_type: "code",
    scope: COLAB_SCOPE,
    // Both are needed for Google to return a refresh token every time.
    access_type: "offline",
    prompt: "consent",
    state: trip.state,
    code_challenge: toBase64Url(await sha256(trip.verifier)),
    code_challenge_method: "S256",
  }).toString();
  const cookie = `${COOKIE}=${await seal("colab-trip", { ...trip, exp: inSeconds(20 * 60) })}; Path=/; Max-Age=1200; HttpOnly; Secure; SameSite=Lax`;
  return new Response(null, { status: 303, headers: { Location: google.href, "Set-Cookie": cookie, "Cache-Control": "no-store" } });
}

async function comeBack(request: Request, url: URL): Promise<Response> {
  const cookie = new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  const trip = cookie ? await unseal<Trip>("colab-trip", cookie) : null;
  const answer = url.searchParams;
  if (!trip || answer.get("state") !== trip.state) {
    return problemPage("This sign-in didn't start here.", "Open the link from your chat again, in the same browser.");
  }
  if (!answer.get("code")) return problemPage("Google didn't link Colab.", `Google said: ${answer.get("error") ?? "no reason given"}. Open the link from your chat to try again.`);

  const reply = await askForTokens({
    grant_type: "authorization_code",
    code: answer.get("code")!,
    redirect_uri: callbackUrl(url),
    client_id: trip.clientId,
    client_secret: trip.clientSecret,
    code_verifier: trip.verifier,
  });
  if (!reply.access_token || !reply.refresh_token) {
    return problemPage("Google didn't complete the sign-in.", `Google said: ${reply.error_description ?? reply.error ?? "no refresh token"}. Check the client secret, then open the link from your chat again.`);
  }
  await saveLink(trip, { clientId: trip.clientId, clientSecret: trip.clientSecret, refreshToken: reply.refresh_token, linkedAt: Date.now() });

  const headers = { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` };
  try {
    // A first harmless call shows right away whether everything is set up.
    await callColab(unlockedToken(reply.access_token), "get_subscription", {});
  } catch (error) {
    const problem = explain(describeError(error instanceof UserError ? error : new UserError("Colab didn't answer.")));
    return page({
      title: "Almost there",
      headers,
      body: `<h1>Signed in, but Colab isn't ready</h1>${problemBox(problem)}<p>Fix that, then go back to your chat and try again. You don't need to sign in again.</p>`,
    });
  }
  return page({ title: "Colab is linked", headers, body: "<h1>Google Colab is linked</h1><p>Go back to your chat and ask it to run something. You can close this page.</p>" });
}
