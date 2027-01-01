import { describe, expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

describe("music and speech", () => {
  test("a song comes with its lyrics, and can be changed later", async () => {
    const song = await chat.make("generate_music", { prompt: "Slow lo-fi", seconds: 60, instrumental: true });
    expect(song.data.item).toMatchObject({ kind: "music", status: "done", text: expect.stringContaining("Rain on the window"), files: [{ mime: "audio/mpeg" }] });
    expect(chat.lastAsked()).toMatchObject({ model: "lyria-4", input: [{ text: "Slow lo-fi\n\nLength: about 60 seconds.\n\nInstrumental only, no vocals." }] });

    await chat.make("generate_music", { prompt: "Add a flute", edit_of: song.data.item.id });
    expect(chat.lastAsked()).toMatchObject({ model: "lyria-4", previous_interaction_id: expect.any(String) });
  });

  test("a picture is turned into music by the model that can see", async () => {
    const picture = await chat.make("generate_image", { prompt: "A forest" });
    await chat.make("generate_music", { prompt: "Music for this", reference: picture.data.item.id });
    expect(chat.lastAsked()).toMatchObject({ model: "lyria-3.5", input: [{ type: "image" }, { type: "text" }] });
  });

  test("speech gets a header that players understand", async () => {
    const { data } = await chat.make("generate_speech", { text: "Hello there", voice: "Puck", style: "cheerful", language: "en-GB" });
    const bytes = Buffer.from(await (await fetch(data.item.files[0].url)).arrayBuffer());
    expect(bytes.subarray(0, 4).toString()).toBe("RIFF");
    expect(bytes.readUInt32LE(24)).toBe(24000);
    expect(chat.lastAsked()).toMatchObject({
      input: [{ type: "text", text: "Hello there", annotations: [{ type: "speech_metadata", style: "cheerful" }] }],
      generation_config: { speech_config: [{ voice: "Puck", language: "en-GB" }] },
    });
  });

  test("a dialogue gives each speaker a voice", async () => {
    await chat.make("generate_speech", { dialogue: [{ speaker: "Ana", text: "Ready?" }, { speaker: "Ben", text: "Always." }], voices: [{ speaker: "Ben", voice: "Charon" }] });
    expect(chat.lastAsked().generation_config.speech_config).toEqual([{ speaker: "Ana", voice: "Kore" }, { speaker: "Ben", voice: "Charon" }]);
    const crowd = await call(chat.client, "generate_speech", { dialogue: ["A", "B", "C"].map((speaker) => ({ speaker, text: "Hi" })) });
    expect(crowd).toMatchObject({ isError: true, text: expect.stringContaining("two speakers") });
  });
});
