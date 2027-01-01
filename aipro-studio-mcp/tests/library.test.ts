import { describe, expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { STRANGER } from "./google.ts";
import { call, connectAs } from "./sign-in.ts";

const chat = openChat();

describe("the library", () => {
  test("pages through everything, newest first", async () => {
    const other = await connectAs(chat.site, { sub: "3003", email: "paging@example.com" });
    for (const prompt of ["One", "Two", "Three"]) await call(other, "generate_image", { prompt });
    const first = await call(other, "list_generations", { limit: 2 });
    expect(first.data.items.map((item: { title: string }) => item.title)).toEqual(["Three", "Two"]);
    const second = await call(other, "list_generations", { limit: 2, before: first.data.next });
    expect(second.data.items.map((item: { title: string }) => item.title)).toEqual(["One"]);
    expect(second.data.next).toBeUndefined();
    expect((await call(other, "list_generations", { kind: "video" })).data.items).toEqual([]);
  });

  test("nobody else can open, use or delete someone's work", async () => {
    const { data } = await chat.make("generate_image", { prompt: "Private" });
    const stranger = await connectAs(chat.site, STRANGER);
    for (const [tool, args] of [
      ["get_generation", { id: data.item.id }],
      ["delete_generation", { id: data.item.id }],
      ["upscale_image", { image: data.item.id }],
    ] as const) {
      expect(await call(stranger, tool, args)).toMatchObject({ isError: true, text: expect.stringContaining("There is no") });
    }
  });

  test("deleting removes the file too", async () => {
    const { data } = await chat.make("generate_image", { prompt: "Gone soon" });
    expect((await call(chat.client, "delete_generation", { id: data.item.id })).text).toContain("Deleted");
    expect((await fetch(data.item.files[0].url)).status).toBe(404);
  });

  test("the wrong kind of file is refused before anything is charged", async () => {
    const clip = await chat.make("generate_video", { prompt: "Drums" });
    const before = chat.google.asked().length;
    const answer = await call(chat.client, "generate_video", { prompt: "Dance", first_frame: clip.data.item.id });
    expect(answer).toMatchObject({ isError: true, text: expect.stringContaining("is a video, but this needs an image") });
    expect(chat.google.asked().length).toBe(before);
  });
});
