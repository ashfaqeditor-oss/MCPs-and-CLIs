import { describe, expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { SAMPLES } from "./google.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

describe("video", () => {
  test("a video is made in the background and its file is fetched from Google", async () => {
    chat.google.polls = 3;
    const first = await call(chat.client, "generate_video", { prompt: "Waves at dusk", seconds: 5, shape: "9:16", resolution: "1080p" });
    expect(first.data.item.status).toBe("working");
    expect(first.text).toContain("charged twice");
    const { data } = await call(chat.client, "get_generation", { id: first.data.item.id });
    expect(data.item).toMatchObject({ status: "done", settings: { length: "5 s", shape: "9:16", resolution: "1080p" }, files: [{ kind: "video", size: SAMPLES.mp4.length }] });
    expect(chat.lastAsked()).toEqual({
      model: "gemini-omni-1.2-flash",
      input: [{ type: "text", text: "Waves at dusk" }],
      response_format: { type: "video", delivery: "uri", aspect_ratio: "9:16", duration: "5s", resolution: "1080p" },
      background: true,
    });
  });

  test("a finished video that isn't ready to download yet is waited for", async () => {
    chat.google.processing = 1;
    expect((await chat.make("generate_video", { prompt: "Rain" })).data.item).toMatchObject({ status: "done", files: [{ kind: "video" }] });
  });

  test("first and last frames are sent in order and explained to the model", async () => {
    const a = await chat.make("generate_image", { prompt: "Morning" });
    const b = await chat.make("generate_image", { prompt: "Evening" });
    await chat.make("generate_video", { prompt: "The sun crosses the sky.", first_frame: a.data.item.id, last_frame: b.data.item.id });
    expect(chat.lastAsked().input.map((part: { type: string }) => part.type)).toEqual(["image", "image", "text"]);
    expect(chat.lastAsked().input[2].text).toContain("first image as the starting frame and the second image as the final frame");
  });

  test("an edit builds on Google's own copy", async () => {
    const first = await chat.make("generate_video", { prompt: "A street", shape: "9:16" });
    const original = chat.google.asked().length;
    const { data } = await chat.make("edit_video", { video: first.data.item.id, prompt: "Make it snow. Keep everything else the same." });
    expect(chat.google.asked().length).toBe(original + 1);
    expect(chat.lastAsked()).toMatchObject({ previous_interaction_id: expect.any(String), input: [{ type: "text" }], response_format: { aspect_ratio: "9:16" } });
    expect(data.item.from).toBe(first.data.item.id);
  });

  test("when Google no longer has the video, our copy is sent instead", async () => {
    const first = await chat.make("generate_video", { prompt: "A street" });
    chat.google.forget();
    const { data } = await chat.make("edit_video", { video: first.data.item.id, prompt: "Make it snow." });
    expect(data.item.status).toBe("done");
    expect(chat.lastAsked().previous_interaction_id).toBeUndefined();
    expect(chat.lastAsked().input[0]).toMatchObject({ type: "video", uri: expect.stringContaining("/v1beta/files/"), mime_type: "video/mp4" });
  });

  test("extending adds up the length and stops at Google's limit", async () => {
    const first = await chat.make("generate_video", { prompt: "A street", seconds: 15 });
    const longer = await chat.make("edit_video", { video: first.data.item.id, mode: "extend", prompt: "A tram arrives.", seconds: 10 });
    expect(longer.data.item.settings.length).toBe("25 s");
    expect(chat.lastAsked()).toMatchObject({ input: [{ text: "Extend this video. A tram arrives." }], response_format: { duration: "10s" } });
    const tooLong = await call(chat.client, "edit_video", { video: longer.data.item.id, mode: "extend", prompt: "It leaves.", seconds: 8 });
    expect(tooLong).toMatchObject({ isError: true, text: expect.stringContaining("limit is 30") });
    const edit = await call(chat.client, "edit_video", { video: longer.data.item.id, prompt: "Make it snow." });
    expect(edit).toMatchObject({ isError: true, text: expect.stringContaining("edit up to 15") });
  });
});
