import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { readApp } from "../src/google/account.ts";
import { systemStore } from "../src/stores.ts";
import { CLIENT, OWNER, STRANGER } from "./google.ts";
import { authorizeUrl, Browser, CALLBACK, call, connect, register } from "./sign-in.ts";
import { Site } from "./site.ts";

const CODE = "a-long-random-setup-code";
const GEMINI = "https://www.googleapis.com/auth/generative-language.retriever";
const CLOUD = "https://www.googleapis.com/auth/cloud-platform";
const FILLED = { client_id: CLIENT.clientId, client_secret: CLIENT.clientSecret };

const site = new Site();
await site.start();
afterAll(async () => {
  delete process.env.SETUP_CODE;
  await site.stop();
});

let browser: Browser;
beforeEach(async () => {
  process.env.SETUP_CODE = CODE;
  await systemStore().delete("google");
  Object.assign(site.google, { apiOff: false, strict: false });
  browser = new Browser();
});

const openSetup = (code = CODE) => browser.open(`${site.origin}/setup?code=${code}`);
const scopesAsked = (response: Response) => new URL(response.headers.get("location")!).searchParams.get("scope")!.split(" ");

describe("who can open the setup page", () => {
  test("only someone with the whole link", async () => {
    for (const code of ["", "guess", `${CODE}x`]) {
      const response = await openSetup(code);
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("<form");
    }
    expect((await openSetup()).status).toBe(200);
  });

  test("nobody, while the owner hasn't saved a code", async () => {
    delete process.env.SETUP_CODE;
    expect((await openSetup("")).status).toBe(503);
    expect((await browser.open(`${site.origin}/setup`, { method: "POST", body: new URLSearchParams({ code: "", ...FILLED }) })).status).toBe(503);
  });
});

test("the page shows the exact address that Google needs", async () => {
  expect(await (await openSetup()).text()).toContain(`<code>${site.origin}/google/callback</code>`);
});

test("setting up takes one trip to Google, and the link works only once", async () => {
  const leaving = await browser.submit(await openSetup(), FILLED);
  const google = new URL(leaving.headers.get("location")!);
  expect(google.origin + google.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(Object.fromEntries(google.searchParams)).toMatchObject({
    client_id: CLIENT.clientId,
    redirect_uri: `${site.origin}/google/callback`,
    response_type: "code",
    scope: `openid email ${GEMINI}`,
    access_type: "offline",
    prompt: "select_account consent",
    code_challenge_method: "S256",
  });
  expect(google.href).not.toContain(CLIENT.clientSecret);

  const done = await browser.open(site.google.visit(google.href));
  const html = await done.text();
  expect(html).toContain("You're set up");
  expect(html).toContain(OWNER.email);
  expect(html).toContain(`<code>${site.origin}/mcp</code>`);
  expect(await readApp()).toMatchObject({ ...CLIENT, owner: OWNER.sub, wide: false });

  expect((await openSetup()).status).toBe(410);
  expect((await browser.open(`${site.origin}/setup`, { method: "POST", body: new URLSearchParams({ code: CODE, ...FILLED }) })).status).toBe(410);
  for (const secret of [CLIENT.clientSecret, CODE, OWNER.email, "google-refresh-"]) expect(await site.findInStorage(secret), secret).toEqual([]);
});

test("right after the setup, the same browser connects without going to Google again", async () => {
  await browser.throughGoogle(site, await openSetup(), FILLED);
  const { client_id } = await register(site);
  const url = await authorizeUrl(site, client_id);

  // Someone else who opens the page at that moment doesn't see whose it is.
  expect(await (await new Browser().open(url)).text()).not.toContain(OWNER.email);

  const page = await browser.open(url);
  expect(await page.clone().text()).toContain(`Continue as ${OWNER.email}`);
  const back = new URL((await browser.submit(page)).headers.get("location")!);
  expect(back.origin + back.pathname).toBe(CALLBACK);
  expect(back.searchParams.get("code")).toBeTruthy();

  // That works for one connection.
  const next = await browser.submit(await browser.open(url));
  expect(next.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
});

describe("when something isn't right yet", () => {
  test("values that can't be a client ID or a secret are caught before the trip", async () => {
    for (const [fields, message] of [
      [{ ...FILLED, client_id: "my-project" }, "isn't a client ID"],
      [{ ...FILLED, client_id: CLIENT.clientSecret }, "isn't a client ID"],
      [{ ...FILLED, client_secret: "two words" }, "isn't a client secret"],
    ] as const) {
      const response = await browser.submit(await openSetup(), fields);
      expect(response.status).toBe(400);
      expect((await response.text()).replaceAll("&#39;", "'")).toContain(message);
    }
  });

  test("a wrong secret is asked for again, and the rest is kept", async () => {
    const page = await browser.throughGoogle(site, await openSetup(), { ...FILLED, client_secret: "GOCSPX-wrong-secret" });
    const html = await page.clone().text();
    expect(html).toContain("accept the client secret");
    expect(html).toContain(`value="${CLIENT.clientId}"`);
    expect(html).toMatch(/name="client_secret" required/);
    const done = await browser.throughGoogle(site, page, { client_secret: CLIENT.clientSecret });
    expect(await done.text()).toContain("You're set up");
  });

  test("when the Gemini API is off, the page links to the right project and keeps the secret, sealed", async () => {
    site.google.apiOff = true;
    const page = await browser.throughGoogle(site, await openSetup(), FILLED);
    const html = await page.clone().text();
    expect(html).toContain("turned off in your Google project");
    expect(html).toContain("generativelanguage.googleapis.com?project=123456789012");
    expect(html).not.toContain(CLIENT.clientSecret);
    expect(await readApp()).toBeNull();
    site.google.apiOff = false;
    expect(await (await browser.throughGoogle(site, page)).text()).toContain("You're set up");
  });

  test("the wider permission is asked for only when Google insists, and is explained first", async () => {
    site.google.strict = true;
    const page = await browser.throughGoogle(site, await openSetup(), FILLED);
    expect(await page.clone().text()).toContain("managing your Google Cloud data");
    const leaving = await browser.submit(page);
    expect(scopesAsked(leaving)).toEqual(["openid", "email", GEMINI, CLOUD]);
    await browser.open(site.google.visit(leaving.headers.get("location")!));
    expect(await readApp()).toMatchObject({ wide: true });

    // Later sign-ins ask for the same.
    const other = new Browser();
    const { client_id } = await register(site);
    expect(scopesAsked(await other.submit(await other.open(await authorizeUrl(site, client_id))))).toContain(CLOUD);
  });

  test("a box that wasn't ticked at Google, and a cancelled sign-in, can be tried again", async () => {
    const unticked = await browser.throughGoogle(site, await openSetup(), FILLED, OWNER, { untick: GEMINI });
    expect(await unticked.clone().text()).toContain("tick every box");
    const cancelled = await browser.throughGoogle(site, unticked, {}, OWNER, { cancel: true });
    expect(await cancelled.clone().text()).toContain("was cancelled");
    expect(await readApp()).toBeNull();
    expect(await (await browser.throughGoogle(site, cancelled)).text()).toContain("You're set up");
  });
});

test("an answer from Google that this browser didn't ask for is ignored", async () => {
  const leaving = await browser.submit(await openSetup(), FILLED);
  const back = site.google.visit(leaving.headers.get("location")!, STRANGER);
  expect((await new Browser().open(back)).status).toBe(400);
  const changed = new URL(back);
  changed.searchParams.set("state", "other");
  expect((await browser.open(changed.href)).status).toBe(400);
  expect(await readApp()).toBeNull();
});

test("a new code lets the owner set the site up again", async () => {
  await browser.throughGoogle(site, await openSetup(), FILLED);
  process.env.SETUP_CODE = "a-second-random-setup-code";
  expect((await openSetup()).status).toBe(403);
  const done = await browser.throughGoogle(site, await openSetup("a-second-random-setup-code"), FILLED, STRANGER);
  expect(await done.text()).toContain("You're set up");
  expect(await readApp()).toMatchObject({ owner: STRANGER.sub });
  expect((await call(await connect(site, STRANGER), "account")).text).toContain(STRANGER.email);
});
