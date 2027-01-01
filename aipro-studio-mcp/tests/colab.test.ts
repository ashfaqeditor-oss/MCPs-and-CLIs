import { expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { SAMPLES } from "./google.ts";
import { call, post } from "./sign-in.ts";

const chat = openChat();
const CLIENT = { client_id: "123-abc.apps.googleusercontent.com", client_secret: "right-secret" };

/** Goes through the linking pages like a person, up to the moment Google sends them back. */
async function toGoogle(fields: Record<string, string>) {
  const link = /https?:\S+/.exec((await call(chat.client, "connect_colab")).text)![0];
  const response = await post(`${chat.site.origin}/colab/link`, { t: new URL(link).searchParams.get("t")!, ...fields });
  return { link, response, cookie: response.headers.get("set-cookie")?.split(";")[0] ?? "", google: new URL(response.headers.get("location") ?? "about:blank") };
}
const comeBack = (cookie: string, state: string) =>
  fetch(`${chat.site.origin}/colab/callback?code=abc&state=${state}`, { headers: { Cookie: cookie } });

test("without a linked account, people are told how to link it", async () => {
  const answer = await call(chat.client, "colab_run", { code: "print(1)" });
  expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("connect_colab") });
});

test("linking sends people to Google with only the Colab permission", async () => {
  const { link, google } = await toGoogle(CLIENT);
  expect(await (await fetch(link)).text()).toContain(`${chat.site.origin}/colab/callback`);
  expect(google.origin).toBe("https://accounts.google.com");
  expect(Object.fromEntries(google.searchParams)).toMatchObject({
    scope: "https://www.googleapis.com/auth/colaboratory",
    access_type: "offline",
    code_challenge_method: "S256",
    client_id: CLIENT.client_id,
  });
});

test("a sign-in that began somewhere else is refused", async () => {
  const { cookie, google } = await toGoogle(CLIENT);
  expect((await comeBack(cookie, "other-state")).status).toBe(400);
  expect((await comeBack("", google.searchParams.get("state")!)).status).toBe(400);
});

test("a wrong client secret is explained", async () => {
  const { cookie, google } = await toGoogle({ ...CLIENT, client_secret: "typo" });
  expect(await (await comeBack(cookie, google.searchParams.get("state")!)).text()).toContain("client secret is invalid");
});

test("once linked, code runs and its plots and files come back", async () => {
  const { cookie, google } = await toGoogle(CLIENT);
  expect(await (await comeBack(cookie, google.searchParams.get("state")!)).text()).toContain("Google Colab is linked");
  expect(await chat.site.findInStorage("google-refresh")).toEqual([]);

  chat.google.python = (code) => {
    if (code.includes("savefig")) chat.google.machineFiles.set("content/.studio/plot-1.png", SAMPLES.png);
    return { stdout: "epoch 1\nepoch 2\n", result: "0.98" };
  };
  const { data, text } = await chat.make("colab_run", { code: "# Train a model\nplt.savefig('x')", gpu: "T4" });
  expect(data.item).toMatchObject({ status: "done", title: "Train a model", settings: { machine: "T4" }, files: [{ kind: "image" }] });
  expect(text).toContain("epoch 2");
  expect(text).toContain("Result: 0.98");
  expect((await call(chat.client, "account")).text).toContain("linked on");
});

test("an error in the code shows the traceback", async () => {
  chat.google.python = () => ({ executionError: { name: "ZeroDivisionError", value: "division by zero", traceback: ["\u001b[0;31mTraceback\u001b[0m", "line 1"] } });
  const { data } = await chat.make("colab_run", { code: "1/0" });
  expect(data.item).toMatchObject({ status: "failed", error: { message: "The code stopped with ZeroDivisionError: division by zero" }, text: "Traceback\nline 1" });
});

test("files from the library are copied to the machine first", async () => {
  chat.google.python = () => ({ stdout: "ok" });
  const image = await chat.make("generate_image", { prompt: "A cat" });
  await chat.make("colab_run", { code: "print('ok')", files: [image.data.item.id] });
  expect(chat.google.machineFiles.get("content/A-cat.png")).toEqual(SAMPLES.png);
});

test("a GPU that the plan doesn't include is explained", async () => {
  const { data } = await chat.make("colab_run", { code: "1", gpu: "A100" });
  expect(data.item.error).toEqual({ message: "Your Colab plan doesn't offer A100.", hint: "You can use: T4, or no GPU." });
});

test("machines are listed and stopped", async () => {
  const { text } = await call(chat.client, "colab_status");
  expect(text).toContain("Colab plan: Pro");
  const machine = /runtimes\/\w+/.exec(text)![0];
  expect((await call(chat.client, "colab_stop", { machine })).text).toBe(`Stopped ${machine}.`);
  expect((await call(chat.client, "colab_status")).text).toContain("No machines are running");
});
