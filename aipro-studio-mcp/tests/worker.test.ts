import { expect, test } from "vitest";
import { createItem, type Item, type Job, newItem, readItem, updateItem } from "../src/library.ts";
import { userIdFor } from "../src/session.ts";
import { needsWorker, runJob } from "../src/worker.ts";
import { openChat } from "./chat.ts";
import { OWNER } from "./google.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

/** Puts a half-finished job in the library, as a worker that disappeared would leave it. */
async function abandoned(run: Job["runs"][number], silentFor = 10 * 60_000): Promise<{ uid: string; item: Item }> {
  const uid = await userIdFor(OWNER.sub);
  const body = { model: "gemini-omni-1.2-flash", input: [{ type: "text", text: "Waves" }] };
  const item = newItem("video", {
    prompt: "Waves",
    title: "Waves",
    settings: {},
    status: "working",
    worker: { id: "gone", seenAt: Date.now() - silentFor },
    job: { body, inputs: [], runs: [run] },
  });
  await createItem(uid, item);
  return { uid, item };
}

test("work that Google had accepted is picked up again, not ordered twice", async () => {
  const { id: googleId } = await (
    await fetch(`${chat.google.origin}/v1beta/interactions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${chat.google.signIn().accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-omni-1.2-flash", input: [] }),
    })
  ).json();
  const before = chat.google.asked().length;
  const { item } = await abandoned({ sentAt: Date.now(), googleId });
  const answer = await call(chat.client, "get_generation", { id: item.id });
  expect(answer.data.item).toMatchObject({ status: "done", files: [{ kind: "video" }] });
  expect(chat.google.asked().length).toBe(before);
});

test("an order that may have reached Google is not repeated", async () => {
  const before = chat.google.asked().length;
  const { item } = await abandoned({ sentAt: Date.now() });
  const answer = await call(chat.client, "get_generation", { id: item.id });
  expect(answer.data.item).toMatchObject({ status: "failed", error: { hint: expect.stringContaining("may have charged") } });
  expect(chat.google.asked().length).toBe(before);
});

test("an order that never left is sent now", async () => {
  const { item } = await abandoned({});
  expect((await call(chat.client, "get_generation", { id: item.id })).data.item.status).toBe("done");
});

test("a second worker leaves a job alone while the first one is busy", async () => {
  const { uid, item } = await abandoned({}, 0);
  expect(needsWorker(item)).toBe(false);
  await runJob({ uid, refreshToken: chat.google.signIn().refreshToken, id: item.id });
  expect(await readItem(uid, item.id)).toMatchObject({ status: "working", worker: { id: "gone" } });
});

test("deleting something that is being made leaves nothing behind", async () => {
  chat.google.polls = 2;
  const { uid, item } = await abandoned({});
  const work = runJob({ uid, refreshToken: chat.google.signIn().refreshToken, id: item.id });
  await new Promise((resolve) => setTimeout(resolve, 500));
  await call(chat.client, "delete_generation", { id: item.id });
  await work;
  expect(await readItem(uid, item.id)).toBeNull();
  expect(await chat.site.findInStorage("isom")).toHaveLength((await call(chat.client, "list_generations", { kind: "video" })).data.items.filter((entry: { files: [] }) => entry.files.length).length);
});

test("a job that can't be started says so instead of hanging", async () => {
  chat.site.broken = true;
  const answer = await call(chat.client, "generate_image", { prompt: "A cat" });
  chat.site.broken = false;
  expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("Nothing was charged") });
});

test("a change that arrives in between is not overwritten", async () => {
  const { uid, item } = await abandoned({}, 0);
  const mark = (name: string) => updateItem(uid, item.id, (current) => ({ ...current, settings: { ...current.settings, [name]: "yes" } }));
  const realFetch = globalThis.fetch;
  let waiting = true;
  globalThis.fetch = async (input, init) => {
    if (waiting && init?.method?.toLowerCase() === "put") {
      waiting = false;
      await mark("second");
    }
    return realFetch(input, init);
  };
  await mark("first").finally(() => (globalThis.fetch = realFetch));
  expect((await readItem(uid, item.id))?.settings).toEqual({ first: "yes", second: "yes" });
});

test("the worker ignores anything this site didn't sign", async () => {
  const before = chat.google.sent.length;
  await fetch(`${chat.site.origin}/internal/run`, { method: "POST", body: "made-up-ticket" });
  await chat.site.idle();
  expect(chat.google.sent.length).toBe(before);
});
