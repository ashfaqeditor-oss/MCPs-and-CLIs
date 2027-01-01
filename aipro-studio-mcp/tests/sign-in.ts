import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { sha256, toBase64Url } from "../src/crypto.ts";
import type { Site } from "./site.ts";

export const GOOD_KEY = "good-key-AAAAAAAAAAAAAAAAAAAAAAAA";
export const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const VERIFIER = "v".repeat(64);

export const post = (url: string, body: Record<string, string>): Promise<Response> =>
  fetch(url, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

export async function register(site: Site, extra: object = {}): Promise<{ client_id: string; client_secret?: string }> {
  const response = await fetch(`${site.origin}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [CALLBACK], token_endpoint_auth_method: "none", ...extra }),
  });
  if (response.status !== 201) throw new Error(await response.text());
  return response.json() as Promise<{ client_id: string }>;
}

export async function authorizeUrl(site: Site, clientId: string, extra: Record<string, string> = {}): Promise<string> {
  const query = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: toBase64Url(await sha256(VERIFIER)),
    code_challenge_method: "S256",
    resource: `${site.origin}/mcp`,
    state: "state-1",
    ...extra,
  };
  return `${site.origin}/oauth/authorize?${new URLSearchParams(query)}`;
}

/** Opens the connect page and sends the form, as a person would. */
export async function enterKey(url: string, key: string, extra: Record<string, string> = {}): Promise<Response> {
  const html = await (await fetch(url)).text();
  const request = /name="request" value="([\w-]+)"/.exec(html)?.[1] ?? "";
  return post(`${new URL(url).origin}/oauth/authorize`, { request, key, ...extra });
}

export async function getCode(site: Site, clientId: string, key = GOOD_KEY): Promise<string> {
  const response = await enterKey(await authorizeUrl(site, clientId), key);
  return new URL(response.headers.get("location") ?? "about:blank").searchParams.get("code") ?? "";
}

export const tokenFields = (clientId: string, code: string): Record<string, string> => ({
  grant_type: "authorization_code",
  client_id: clientId,
  code,
  redirect_uri: CALLBACK,
  code_verifier: VERIFIER,
});

export async function getTokens(site: Site, key = GOOD_KEY): Promise<{ access_token: string; refresh_token: string; client_id: string }> {
  const { client_id } = await register(site);
  const response = await post(`${site.origin}/oauth/token`, tokenFields(client_id, await getCode(site, client_id, key)));
  return { ...((await response.json()) as { access_token: string; refresh_token: string }), client_id };
}

/** A connected chat app. */
export async function connect(site: Site, key = GOOD_KEY): Promise<Client> {
  const { access_token } = await getTokens(site, key);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${site.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } } }));
  return client;
}

export interface Answer {
  isError?: boolean;
  text: string;
  data: any;
  content: { type: string; text?: string; data?: string }[];
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Answer> {
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Answer["content"]; structuredContent?: unknown };
  return { isError: result.isError, text: result.content.map((part) => part.text ?? "").join("\n"), data: result.structuredContent, content: result.content };
}
