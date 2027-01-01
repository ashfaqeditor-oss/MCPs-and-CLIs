import { type AuthInfo, OAuthError, OAuthErrorCode, oauthMetadataResponse } from "@modelcontextprotocol/server";
import { clientSecret, findClient, isTrustedRedirect, type OAuthClient, saveClient } from "./clients.ts";
import { inSeconds, same, sha256, toBase64Url } from "./crypto.ts";
import { json, preflight, readForm } from "./http.ts";
import { readAccessToken, redeemCode, refreshConnection, revokeConnection, startConnection } from "./session.ts";

// The endpoints that chat apps call to register, to get tokens and to renew them.

export const MCP_PATH = "/mcp";

export async function handleOAuth(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/.well-known/")) return describeSignIn(request, url);
  if (request.method === "OPTIONS") return preflight();

  const route = `${request.method} ${url.pathname}`;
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

// ---------------------------------------------------------------- checking tokens on each call

export async function verifyAccessToken(token: string): Promise<AuthInfo> {
  const session = await readAccessToken(token);
  if (!session) throw new OAuthError(OAuthErrorCode.InvalidToken, "The sign-in has expired");
  return { token, clientId: session.clientId, scopes: [], expiresAt: session.exp, extra: { session } };
}
