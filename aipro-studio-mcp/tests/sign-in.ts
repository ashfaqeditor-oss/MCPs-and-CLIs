import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { sha256, toBase64Url } from "../src/crypto.ts";
import { saveApp } from "../src/google/account.ts";
import { type Account, CLIENT, OWNER } from "./google.ts";
import type { Site } from "./site.ts";

export const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const VERIFIER = "v".repeat(64);

export const post = (url: string, body: Record<string, string>): Promise<Response> =>
  fetch(url, { method: "POST", body: new URLSearchParams(body), redirect: "manual" });

/** Saves what the setup page would, so that tests about other things can start right away. */
export const setUp = (owner: Account = OWNER): Promise<void> => saveApp({ ...CLIENT, owner: owner.sub, wide: false, usedCode: "" });

/** Enough of a browser to follow a sign-in: it keeps cookies and sends forms. */
export class Browser {
  cookies = new Map<string, string>();

  async open(url: string, init: RequestInit = {}): Promise<Response> {
    const cookie = [...this.cookies].map((pair) => pair.join("=")).join("; ");
    const response = await fetch(url, { ...init, redirect: "manual", headers: { ...init.headers, ...(cookie && { Cookie: cookie }) } });
    for (const line of response.headers.getSetCookie()) {
      const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(line) ?? [];
      if (line.includes("Max-Age=0")) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }

  /** Sends the form on a page, as the button does. */
  async submit(page: Response, fields: Record<string, string> = {}): Promise<Response> {
    const html = await page.text();
    const action = /<form method="post" action="([^"]+)"/.exec(html)?.[1];
    if (!action) throw new Error(`There is no form on this page: ${html.replace(/[\s\S]*<main/, "")}`);
    const filled = [...html.matchAll(/<input [^>]*name="(\w+)"[^>]*value="([^"]*)"/g)].map(([, name, value]) => [name!, decode(value!)]);
    const body = new URLSearchParams({ ...Object.fromEntries(filled), ...fields });
    return this.open(`${new URL(page.url).origin}${action}`, { method: "POST", body });
  }

  /** Goes from a form on this site to Google, signs in there, and comes back. */
  async throughGoogle(site: Site, page: Response, fields?: Record<string, string>, ...visit: VisitOptions): Promise<Response> {
    const leaving = await this.submit(page, fields);
    const address = leaving.headers.get("location");
    if (!address?.startsWith("https://accounts.google.com/")) throw new Error(`This doesn't lead to Google: ${leaving.status} ${address} ${await leaving.text()}`);
    return this.open(site.google.visit(address, ...visit));
  }
}
type VisitOptions = Parameters<Site["google"]["visit"]> extends [string, ...infer Rest] ? Rest : never;

const decode = (text: string): string => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));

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

/** Opens the connect page, continues with Google, and returns where the person ends up. */
export async function signIn(site: Site, url: string, ...visit: VisitOptions): Promise<Response> {
  const browser = new Browser();
  return browser.throughGoogle(site, await browser.open(url), {}, ...visit);
}

export async function getCode(site: Site, clientId: string, account = OWNER): Promise<string> {
  const back = await signIn(site, await authorizeUrl(site, clientId), account);
  return new URL(back.headers.get("location") ?? "about:blank").searchParams.get("code") ?? "";
}

export const tokenFields = (clientId: string, code: string): Record<string, string> => ({
  grant_type: "authorization_code",
  client_id: clientId,
  code,
  redirect_uri: CALLBACK,
  code_verifier: VERIFIER,
});

export async function getTokens(site: Site, account = OWNER): Promise<{ access_token: string; refresh_token: string; client_id: string }> {
  const { client_id } = await register(site);
  const response = await post(`${site.origin}/oauth/token`, tokenFields(client_id, await getCode(site, client_id, account)));
  return { ...((await response.json()) as { access_token: string; refresh_token: string }), client_id };
}

/** A connected chat app. */
export async function connect(site: Site, account = OWNER): Promise<Client> {
  const { access_token } = await getTokens(site, account);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${site.origin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${access_token}` } } }));
  return client;
}

/** Another person's library. A site has one owner, so this hands it over for a moment. */
export async function connectAs(site: Site, account: Account): Promise<Client> {
  await setUp(account);
  try {
    return await connect(site, account);
  } finally {
    await setUp();
  }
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
