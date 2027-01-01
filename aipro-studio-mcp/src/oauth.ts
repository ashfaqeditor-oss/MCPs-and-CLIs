import { timingSafeEqual } from "node:crypto";
import { type AuthInfo, OAuthError, OAuthErrorCode, oauthMetadataResponse } from "@modelcontextprotocol/server";
import { clientSecret, findClient, isTrustedRedirect, type OAuthClient, redirectMatches, saveClient } from "./clients.ts";
import { inSeconds, seal, sha256, toBase64Url, unseal, utf8 } from "./crypto.ts";
import { describeError, explain } from "./errors.ts";
import { acceptKey } from "./google/keys.ts";
import { escapeHtml, json, preflight, setting } from "./http.ts";
import { page, problemBox, problemPage } from "./pages.ts";
import {
  clearOldCodes,
  createCode,
  readAccessToken,
  redeemCode,
  refreshConnection,
  revokeConnection,
  startConnection,
  userIdFor,
} from "./session.ts";

export const MCP_PATH = "/mcp";
const KEY_PAGE = "https://aistudio.google.com/apikey";

/** What the app asked for. Travels through the connect page sealed, so it can't be edited. */
interface SignInRequest {
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  state?: string;
}

export async function handleOAuth(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/.well-known/")) return describeSignIn(request, url);
  if (request.method === "OPTIONS") return preflight();

  const route = `${request.method} ${url.pathname}`;
  if (route === "GET /oauth/authorize") return showSignIn(url);
  if (route === "POST /oauth/authorize") return finishSignIn(request, url);
  if (route === "POST /oauth/token") return giveTokens(request);
  if (route === "POST /oauth/register") return register(request);
  if (route === "POST /oauth/revoke") {
    await revokeConnection((await readForm(request)).get("token") ?? "");
    return json({});
  }
  return json({ error: "not_found" }, 404);
}

/** The two documents that tell an app where to sign in. Some apps add the server's path to the address, some don't. */
function describeSignIn(request: Request, url: URL): Response {
  const path = url.pathname.startsWith("/.well-known/oauth-protected-resource")
    ? `/.well-known/oauth-protected-resource${MCP_PATH}`
    : "/.well-known/oauth-authorization-server";
  const document = oauthMetadataResponse(new Request(new URL(path, url), { method: request.method, headers: request.headers }), {
    resourceServerUrl: new URL(MCP_PATH, url.origin),
    resourceName: "AI Pro Studio",
    oauthMetadata: {
      issuer: url.origin,
      authorization_endpoint: `${url.origin}/oauth/authorize`,
      token_endpoint: `${url.origin}/oauth/token`,
      registration_endpoint: `${url.origin}/oauth/register`,
      revocation_endpoint: `${url.origin}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      authorization_response_iss_parameter_supported: true,
    },
  });
  return document ?? json({ error: "not_found" }, 404);
}

// ---------------------------------------------------------------- the connect page

async function showSignIn(url: URL): Promise<Response> {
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

  return signInPage({ clientId: client.id, clientName: client.name, redirectUri, challenge, state });
}

async function signInPage(wanted: SignInRequest, problem?: string): Promise<Response> {
  const name = escapeHtml(wanted.clientName);
  const target = new URL(wanted.redirectUri);
  const place = target.protocol.startsWith("http") ? target.host : wanted.clientName;
  const needsCode = setting("ACCESS_CODE") !== undefined;
  return page({
    title: `Connect to ${wanted.clientName}`,
    status: problem ? 400 : 200,
    // Browsers check form targets again after a redirect, so the app's address has to be listed.
    formTargets: [target.protocol.startsWith("http") ? target.origin : target.protocol],
    script: `document.querySelector("form").addEventListener("submit", (event) => { const button = event.target.querySelector("button"); button.disabled = true; button.textContent = "Checking your key…"; }); addEventListener("pageshow", (event) => { if (event.persisted) location.reload(); });`,
    body: `
      <h1>Connect Google's AI tools to ${name}</h1>
      <p>Paste your Gemini API key. ${name} can then make images, videos, music and speech for you with Google's models, and ask Gemini questions.</p>
      ${problemBox(problem)}
      <form method="post" action="/oauth/authorize">
        <input type="hidden" name="request" value="${await seal("authorize", { ...wanted, exp: inSeconds(60 * 60) })}">
        <label for="key">Gemini API key</label>
        <input type="password" id="key" name="key" required autocomplete="off" autocapitalize="off" spellcheck="false" autofocus>
        ${needsCode ? `<label for="code">Access code for this site</label><input type="password" id="code" name="code" required autocomplete="off">` : ""}
        <button type="submit">Connect</button>
      </form>
      <p class="note">No key yet? <a href="${KEY_PAGE}" target="_blank" rel="noreferrer">Create one in Google AI Studio</a>. Images, video and music need billing turned on for the key.</p>
      <p class="note">Have Google AI Pro? It includes $10 a month for this. Choose “Claim monthly credits” in AI Studio.</p>
      <p class="note">Google charges what you make to your key. The key is stored encrypted in ${name}'s sign-in, not on this site. Next you go back to ${escapeHtml(place)}.</p>`,
  });
}

async function finishSignIn(request: Request, url: URL): Promise<Response> {
  const form = await readForm(request);
  const wanted = await unseal<SignInRequest>("authorize", form.get("request") ?? "");
  if (!wanted) return problemPage("This page was open for too long.", "Start again from your chat app.");

  const code = setting("ACCESS_CODE");
  if (code && !same(form.get("code") ?? "", code)) return signInPage(wanted, "That access code isn't right.");
  let key: string;
  try {
    key = await acceptKey(form.get("key") ?? "");
  } catch (error) {
    return signInPage(wanted, explain(describeError(error)));
  }

  await clearOldCodes();
  const { clientId, clientName, redirectUri, challenge, state } = wanted;
  const session = { uid: await userIdFor(key), key, client: clientName, clientId };
  return sendBack(url, redirectUri, { code: await createCode({ redirectUri, challenge, session }), state });
}

function sendBack(url: URL, redirectUri: string, values: Record<string, string | undefined>): Response {
  const target = new URL(redirectUri);
  for (const [name, value] of Object.entries({ ...values, iss: url.origin })) if (value !== undefined) target.searchParams.set(name, value);
  return new Response(null, { status: 303, headers: { Location: target.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
}

// ---------------------------------------------------------------- endpoints for the app

async function giveTokens(request: Request): Promise<Response> {
  const form = await readForm(request);
  const refuse = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

  const basic = /^Basic (.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
  const [basicId, basicSecret] = basic ? Buffer.from(basic, "base64").toString("utf8").split(":").map(decodeURIComponent) : [];
  const clientId = basicId ?? form.get("client_id") ?? "";
  const client = await findClient(clientId);
  if (!client) return refuse("invalid_client", "Unknown client. Register again.", 401);
  if (client.auth !== "none" && !same(basicSecret ?? form.get("client_secret") ?? "", await clientSecret(client.id))) {
    return refuse("invalid_client", "Wrong client secret", 401);
  }

  const grant = form.get("grant_type");
  if (grant === "refresh_token") {
    const tokens = await refreshConnection(form.get("refresh_token") ?? "", client.id);
    return tokens ? json(tokens) : refuse("invalid_grant", "The connection has expired. Connect again.");
  }
  if (grant !== "authorization_code") return refuse("unsupported_grant_type", "Use authorization_code or refresh_token");

  const record = await redeemCode(form.get("code") ?? "");
  if (!record || record.session.clientId !== client.id) return refuse("invalid_grant", "The code has expired or was already used");
  if (form.get("redirect_uri") !== record.redirectUri) return refuse("invalid_grant", "redirect_uri doesn't match");
  if (!same(toBase64Url(await sha256(form.get("code_verifier") ?? "")), record.challenge)) return refuse("invalid_grant", "code_verifier doesn't match");
  return json(await startConnection(record.session));
}

async function register(request: Request): Promise<Response> {
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const uris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter((uri): uri is string => typeof uri === "string") : [];
  if (uris.length === 0 || uris.length > 20 || !uris.every(isTrustedRedirect)) {
    return json({ error: "invalid_redirect_uri", error_description: "This site only accepts known chat apps. The site's owner can allow more with EXTRA_REDIRECT_HOSTS." }, 400);
  }
  const auth = (["client_secret_post", "client_secret_basic"] as const).find((method) => method === body?.token_endpoint_auth_method) ?? "none";
  const client: OAuthClient = await saveClient({ name: readableName(body?.client_name), redirectUris: uris, auth });
  return json(
    {
      client_id: client.id,
      client_id_issued_at: inSeconds(0),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: client.auth,
      ...(client.auth !== "none" && { client_secret: await clientSecret(client.id), client_secret_expires_at: 0 }),
    },
    201,
  );
}

const readableName = (name: unknown): string =>
  (typeof name === "string" ? name.replace(/[^\p{L}\p{N} .()_-]/gu, "").trim().slice(0, 50) : "") || "your chat app";

const readForm = async (request: Request): Promise<URLSearchParams> => new URLSearchParams(await request.text());

function same(given: string, expected: string): boolean {
  const a = utf8(given);
  const b = utf8(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- checking tokens on each call

export async function verifyAccessToken(token: string): Promise<AuthInfo> {
  const session = await readAccessToken(token);
  if (!session) throw new OAuthError(OAuthErrorCode.InvalidToken, "The sign-in has expired");
  return { token, clientId: session.clientId, scopes: [], expiresAt: session.exp, extra: { session } };
}
