import { describe, expect, test } from "vitest";
import { BUSY_WAITS } from "../src/google/generate.ts";
import { openChat } from "./chat.ts";
import { refusal, SAMPLES } from "./google.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

describe("images", () => {
  test("an image is made, kept and shown", async () => {
    const answer = await call(chat.client, "generate_image", { prompt: "A red kite over the sea", shape: "16:9", size: "2K", quality: "best", transparent: true });
    expect(answer.data.item).toMatchObject({ kind: "image", status: "done", title: "A red kite over the sea" });
    expect(chat.lastAsked()).toEqual({
      model: "gemini-nano-banana-3",
      input: [{ type: "text", text: "A red kite over the sea" }],
      response_format: { type: "image", image_size: "2K", mime_type: "image/png", aspect_ratio: "16:9", background: "transparent" },
      generation_config: { thinking_level: "high" },
      background: true,
    });
    const file = await fetch(answer.data.item.files[0].url);
    expect(file.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(SAMPLES.png);
  });

  test("several versions come from separate requests, and one failure doesn't spoil the rest", async () => {
    chat.google.next.push(({ path }) => (path === "/v1beta/interactions" ? refusal(400, "safety", "Blocked by the safety policy.") : undefined));
    const before = chat.google.asked().length;
    const { data, text } = await chat.make("generate_image", { prompt: "Four hats", count: 4 });
    expect(chat.google.asked().length - before).toBe(4);
    expect(data.item.files).toHaveLength(3);
    expect(text).toContain("1 of 4 could not be made");
    expect(text).toContain(`${data.item.id}#2`);
  });

  test("an edit sends the earlier picture, found by its ID", async () => {
    const first = await chat.make("generate_image", { prompt: "A cat" });
    const { data } = await chat.make("generate_image", { prompt: "Add a hat", references: [`${first.data.item.id}#1`] });
    expect(chat.lastAsked().input).toEqual([
      { type: "image", data: SAMPLES.png.toString("base64"), mime_type: "image/png" },
      { type: "text", text: "Add a hat" },
    ]);
    expect(data.item.from).toBe(first.data.item.id);
  });

  test("upscaling sends only the picture", async () => {
    const first = await chat.make("generate_image", { prompt: "A cat" });
    await chat.make("upscale_image", { image: first.data.item.id, size: "4K" });
    expect(chat.lastAsked()).toMatchObject({
      input: [{ type: "image" }],
      response_format: { type: "image", image_size: "4K" },
      generation_config: { image_config: { task: "upscale" } },
    });
  });
});

describe("when Google says no", () => {
  const make = () => call(chat.client, "generate_image", { prompt: "A cat" });
  const refuse = (...args: Parameters<typeof refusal>) => chat.google.next.push(({ path }) => (path === "/v1beta/interactions" ? refusal(...args) : undefined));

  test.each([
    ["an API that is turned off", 403, "permission_denied", "Gemini API has not been used in project 1 before or it is disabled.", "Turn on the Gemini API"],
    ["no billing", 400, "failed_precondition", "Billing is not enabled for this project.", "billing turned on"],
    ["no free use of this model", 429, "quota_exceeded", "Quota exceeded for metric free_tier_requests, limit: 0", "billing turned on"],
    ["an empty prepaid balance", 402, "payment_required", "Your credit balance is depleted.", "aistudio.google.com/billing"],
    ["a safety block", 400, "image_safety", "Unable to show the generated image.", "Rephrase the prompt"],
    ["a used up day", 429, "quota_exceeded", "You have exceeded your quota.", "resets at midnight"],
    ["a project that may not use it", 403, "permission_denied", "The caller does not have permission.", "isn't allowed"],
  ])("%s is explained", async (_, status, code, message, advice) => {
    refuse(status, code, message);
    const before = chat.google.asked().length;
    expect(await make()).toMatchObject({ isError: true, text: expect.stringContaining(advice) });
    expect(chat.google.asked().length - before).toBe(1);
  });

  test("a problem that shows up after Google accepted the job is explained too", async () => {
    chat.google.failures.push({ code: "prohibited_content", message: "The prompt could not be used." });
    expect((await make()).text).toMatch(/The prompt could not be used\. Google's safety filter/);
  });

  test("when Google is busy, the same job is sent again", async () => {
    BUSY_WAITS.fill(20);
    refuse(503, "service_unavailable", "The model is overloaded.");
    refuse(429, "rate_limit_exceeded", "You exceeded your current quota, please check your plan and billing details.");
    chat.google.failures.push({ code: "UNAVAILABLE", message: "The model is overloaded." }, { code: "RESOURCE_EXHAUSTED", message: "Too many requests per minute." });
    const before = chat.google.asked().length;
    expect((await make()).data.item.status).toBe("done");
    expect(chat.google.asked().length - before).toBe(5);
  });

  test("a model that can't work in the background is asked again without it", async () => {
    chat.google.background = false;
    const { data } = await chat.make("generate_image", { prompt: "Drums" });
    expect(data.item.status).toBe("done");
    expect(chat.lastAsked().background).toBeUndefined();
  });
});
