import { type OAuthClientProvider, auth, Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { systemStore } from "../src/stores.ts";
import { OWNER, STRANGER } from "./google.ts";
import { authorizeUrl, Browser, call, CALLBACK, connect, getCode, getTokens, post, register, setUp, signIn, tokenFields } from "./sign-in.ts";
import { Site } from "./site.ts";

let site: Site;
beforeAll(async () => {
  site = await new Site().start();
  await setUp();
});
afterAll(() => site.stop());
afterEach(() => {
  delete process.env.EXTRA_REDIRECT_HOSTS;
});

describe("finding out how to sign in", () => {
  test("a call without a token points to the sign-in details", async () => {
    const response = await fetch(`${site.origin}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${site.origin}/.well-known/oauth-protected-resource/mcp"`);
  });

  test("the sign-in details name this server exactly", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const details = await (await fetch(site.origin + path)).json();
      expect(details).toMatchObject({ resource: `${site.origin}/mcp`, authorization_servers: [expect.stringContaining(site.origin)] });
    }
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]) {
      const server = await (await fetch(site.origin + path)).json();
      expect(server).toMatchObject({
        issuer: site.origin,
        authorization_endpoint: `${site.origin}/oauth/authorize`,
        token_endpoint: `${site.origin}/oauth/token`,
        registration_endpoint: `${site.origin}/oauth/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }
  });

  test("a browser that opens the link sees the home page", async () => {
    const response = await fetch(`${site.origin}/mcp`, { headers: { Accept: "text/html" }, redirect: "manual" });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/");
  });
});

test("the official MCP client can sign in, connect and come back after its token has expired", async () => {
  let saved: { client?: any; tokens?: any; verifier?: string; page?: URL } = {};
  const provider: OAuthClientProvider = {
    redirectUrl: "http://localhost:5050/callback",
    clientMetadata: { client_name: "Claude Code", redirect_uris: ["http://localhost:5050/callback"] },
    state: () => "my-state",
    clientInformation: () => saved.client,
    saveClientInformation: (client) => void (saved.client = client),
    tokens: () => saved.tokens,
    saveTokens: (tokens) => void (saved.tokens = tokens),
    redirectToAuthorization: (url) => void (saved.page = url),
    saveCodeVerifier: (verifier) => void (saved.verifier = verifier),
    codeVerifier: () => saved.verifier!,
  };
  const serverUrl = `${site.origin}/mcp`;
  expect(await auth(provider, { serverUrl })).toBe("REDIRECT");

  const back = new URL((await signIn(site, saved.page!.href)).headers.get("location")!);
  expect(back.origin).toBe("http://localhost:5050");
  expect(back.searchParams.get("state")).toBe("my-state");
  const reply = { serverUrl, authorizationCode: back.searchParams.get("code")!, iss: back.searchParams.get("iss")! };
  expect(await auth(provider, reply)).toBe("AUTHORIZED");

  // A broken access token makes the client fetch a new one by itself.
  saved.tokens = { ...saved.tokens, access_token: `${saved.tokens.access_token}x` };
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider }));
  expect((await client.listTools()).tools.length).toBeGreaterThan(5);
});

describe("the connect page", () => {
  test("one button leads to Google and back to the app", async () => {
    const { client_id } = await register(site);
    const back = new URL((await signIn(site, await authorizeUrl(site, client_id))).headers.get("location")!);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(Object.fromEntries(back.searchParams)).toMatchObject({ code: expect.stringMatching(/^[\w-]{43}$/), state: "state-1", iss: site.origin });
  });

  test("only the Google account that set up the site can connect", async () => {
    const { client_id } = await register(site);
    const response = await signIn(site, await authorizeUrl(site, client_id), STRANGER);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    const html = await response.text();
    expect(html).toContain(STRANGER.email);
    expect(html).not.toContain(OWNER.email);
  });

  test("a cancelled sign-in can be tried again on the same page", async () => {
    const { client_id } = await register(site);
    const browser = new Browser();
    const page = await browser.throughGoogle(site, await browser.open(await authorizeUrl(site, client_id)), {}, OWNER, { cancel: true });
    expect(await page.clone().text()).toContain("was cancelled");
    expect((await browser.throughGoogle(site, page)).headers.get("location")).toContain(CALLBACK);
  });

  test("another website can't press the button for someone", async () => {
    const { client_id } = await register(site);
    const html = await (await fetch(await authorizeUrl(site, client_id))).text();
    const body = new URLSearchParams({ request: /name="request" value="([\w-]+)"/.exec(html)![1]! });
    const send = (from: string) => fetch(`${site.origin}/oauth/authorize`, { method: "POST", body, redirect: "manual", headers: { "Sec-Fetch-Site": from } });
    expect((await send("cross-site")).status).toBe(403);
    expect((await send("same-origin")).status).toBe(303);
  });

  test("before the site is set up, the page says what to do first", async () => {
    await systemStore().delete("google");
    const { client_id } = await register(site);
    const response = await fetch(await authorizeUrl(site, client_id));
    await setUp();
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("open the setup link first");
  });

  test("a site that isn't a known chat app can't register", async () => {
    await expect(register(site, { redirect_uris: ["https://evil.example/callback"] })).rejects.toThrow("known chat apps");
    process.env.EXTRA_REDIRECT_HOSTS = "my-chat.example";
    expect((await register(site, { redirect_uris: ["https://my-chat.example/callback"] })).client_id).toMatch(/^app_/);
  });

  test("a changed return address gets an error page, not a redirect", async () => {
    const { client_id } = await register(site);
    for (const redirect_uri of ["https://evil.example/", "https://claude.ai/other", "javascript:alert(1)"]) {
      const response = await fetch(await authorizeUrl(site, client_id, { redirect_uri }), { redirect: "manual" });
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  });

  test("requests without PKCE or for another server are sent back with an error", async () => {
    const { client_id } = await register(site);
    for (const [change, error] of [
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ resource: "https://other.example/mcp" }, "invalid_target"],
      [{ response_type: "token" }, "unsupported_response_type"],
    ] as const) {
      const response = await fetch(await authorizeUrl(site, client_id, change), { redirect: "manual" });
      expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe(error);
    }
  });

  test("the page can't be framed or cached, and only leads back to the app", async () => {
    const { client_id } = await register(site, { client_name: `<img src=x onerror=alert(1)>` });
    const response = await fetch(await authorizeUrl(site, client_id));
    const policy = response.headers.get("content-security-policy")!;
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'self' https://accounts.google.com https://claude.ai;");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("<img");
  });
});

describe("tokens", () => {
  const exchange = (fields: Record<string, string>) => post(`${site.origin}/oauth/token`, fields);
  const refresh = (client_id: string, refresh_token: string) => exchange({ grant_type: "refresh_token", client_id, refresh_token });

  test("a code works once, with the right verifier, for the app that asked", async () => {
    const { client_id } = await register(site);
    const other = await register(site);
    const wrong = { ...tokenFields(client_id, await getCode(site, client_id)), code_verifier: "w".repeat(64) };
    expect(await (await exchange(wrong)).json()).toMatchObject({ error: "invalid_grant" });
    expect(await (await exchange(tokenFields(other.client_id, await getCode(site, client_id)))).json()).toMatchObject({ error: "invalid_grant" });

    const fields = tokenFields(client_id, await getCode(site, client_id));
    expect((await exchange(fields)).status).toBe(200);
    expect(await (await exchange(fields)).json()).toMatchObject({ error: "invalid_grant" });
  });

  test("apps with a secret have to use it", async () => {
    const { client_id, client_secret } = await register(site, { token_endpoint_auth_method: "client_secret_post" });
    const fields = tokenFields(client_id, await getCode(site, client_id));
    expect((await exchange({ ...fields, client_secret: "guess" })).status).toBe(401);
    expect((await exchange({ ...fields, client_secret: client_secret! })).status).toBe(200);
  });

  test("refreshing gives new tokens, forgives one repeat, and then refuses the old token", async () => {
    const first = await getTokens(site);
    const second = (await (await refresh(first.client_id, first.refresh_token)).json()) as typeof first;
    expect(second.access_token).toMatch(/^aps_a_/);
    expect((await refresh(first.client_id, first.refresh_token)).status).toBe(200);
    await refresh(first.client_id, second.refresh_token);
    expect(await (await refresh(first.client_id, first.refresh_token)).json()).toMatchObject({ error: "invalid_grant" });
  });

  test("disconnecting ends the connection", async () => {
    const { client_id, refresh_token } = await getTokens(site);
    expect((await post(`${site.origin}/oauth/revoke`, { token: refresh_token })).status).toBe(200);
    expect((await refresh(client_id, refresh_token)).status).toBe(400);
  });

  test("the Google sign-in never appears in what is stored or sent out", async () => {
    const { access_token, refresh_token } = await getTokens(site);
    for (const token of [access_token, refresh_token]) {
      expect(Buffer.from(token.slice(6), "base64url").includes("google-refresh-")).toBe(false);
    }
    expect(await site.findInStorage("google-refresh-")).toEqual([]);
  });

  test("a changed token is refused", async () => {
    const { access_token } = await getTokens(site);
    const response = await fetch(`${site.origin}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${access_token.slice(0, -4)}AAAA` } });
    expect(response.status).toBe(401);
  });
});

describe("the Google sign-in behind a connection", () => {
  test("an access token that ends early is renewed without anyone noticing", async () => {
    const client = await connect(site);
    await call(client, "generate_image", { prompt: "A cat" });
    site.google.expire();
    expect((await call(client, "generate_image", { prompt: "A dog" })).data.item.status).toBe("done");
  });

  test("when someone removes the app from their Google account, the chat says to connect again", async () => {
    const client = await connect(site);
    site.google.signOutAll();
    const answer = await call(client, "generate_image", { prompt: "A cat" });
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("connect it again") });
    expect((await call(client, "account")).text).toContain("Your Google sign-in has ended");
  });

  test("a busy sign-in service isn't mistaken for a sign-in that ended", async () => {
    const client = await connect(site);
    site.google.next.push(({ path }) => (path === "/token" ? { status: 429, body: { error: "rate_limit_exceeded" } } : undefined));
    expect((await call(client, "account")).text).toContain("its sign-in service didn't answer. Try again in a minute.");
    expect((await call(client, "account")).text).toContain("Google sign-in: works");
  });

  test("access tokens go to Google's API and nowhere else", async () => {
    const before = site.google.sent.length;
    const client = await connect(site);
    await call(client, "generate_video", { prompt: "Waves" });
    await site.idle();
    for (const { path, headers } of site.google.sent.slice(before)) {
      expect(headers["x-goog-api-key"], path).toBeUndefined();
      expect(String(headers.authorization ?? ""), path).toMatch(path === "/token" ? /^$/ : /^Bearer google-access-\d+$/);
    }
  });
});
