import { describe, expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { error, SAMPLES } from "./google.ts";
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
    chat.google.next.push(({ path }) => (path === "/v1beta/interactions" ? error(400, "INVALID_ARGUMENT", "Blocked by the safety policy.") : undefined));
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
  const refuse = (...args: Parameters<typeof error>) => chat.google.next.push(({ path }) => (path === "/v1beta/interactions" ? error(...args) : undefined));

  test("a missing payment method is explained", async () => {
    refuse(429, "RESOURCE_EXHAUSTED", "Quota exceeded for metric free_tier_requests, limit: 0");
    const answer = await call(chat.client, "generate_image", { prompt: "A cat" });
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("billing turned on") });
  });

  test("a safety block is explained", async () => {
    refuse(400, "INVALID_ARGUMENT", "The request was blocked: PROHIBITED_CONTENT");
    expect((await call(chat.client, "generate_image", { prompt: "…" })).text).toContain("Rephrase the prompt");
  });

  test("a model that can't work in the background is asked again without it", async () => {
    chat.google.background = false;
    const { data } = await chat.make("generate_music", { prompt: "Drums" });
    expect(data.item.status).toBe("done");
    expect(chat.lastAsked().background).toBeUndefined();
  });
});
