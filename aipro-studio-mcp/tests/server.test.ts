import { describe, expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

test("every tool follows the rules of the connector directory", async () => {
  const { tools } = await chat.client.listTools();
  for (const tool of tools) {
    expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
    expect(tool.title, tool.name).toBeTruthy();
    expect(tool.description, tool.name).toBeTruthy();
    expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
    expect(typeof tool.annotations?.destructiveHint, tool.name).toBe("boolean");
  }
  expect(tools.map((tool) => tool.name).sort()).toMatchInlineSnapshot(`
    [
      "account",
      "ask_gemini",
      "colab_run",
      "colab_status",
      "colab_stop",
      "connect_colab",
      "delete_generation",
      "edit_video",
      "generate_image",
      "generate_music",
      "generate_speech",
      "generate_video",
      "get_generation",
      "list_generations",
      "list_models",
      "upload_media",
      "upscale_image",
    ]
  `);
});

test("the player arrives in one piece and may only load files from this site", async () => {
  const { tools } = await chat.client.listTools();
  const uri = (tools.find((tool) => tool.name === "generate_video")?._meta?.ui as { resourceUri: string }).resourceUri;
  const [player] = (await chat.client.readResource({ uri })).contents as { mimeType: string; text: string; _meta: any }[];
  expect(player!.mimeType).toBe("text/html;profile=mcp-app");
  expect(player!.text.match(/<script/g)).toHaveLength(1);
  expect(player!._meta.ui.csp).toEqual({ connectDomains: [chat.site.origin], resourceDomains: [chat.site.origin] });
});

describe("Gemini", () => {
  test("an answer can search, cite and continue", async () => {
    const first = await call(chat.client, "ask_gemini", { prompt: "What's new?", google_search: true, thinking: "low", instructions: "Be brief." });
    expect(first.text).toContain("You asked: What's new?");
    expect(first.text).toContain("1. News: https://example.com/news");
    expect(chat.lastAsked()).toMatchObject({ model: "gemini-helium", tools: [{ type: "google_search" }], system_instruction: "Be brief.", generation_config: { thinking_level: "low" } });
    await call(chat.client, "ask_gemini", { prompt: "And then?", conversation: first.data.conversation });
    expect(chat.lastAsked().previous_interaction_id).toBe(first.data.conversation);
  });

  test("YouTube links go to Gemini as they are", async () => {
    await call(chat.client, "ask_gemini", { prompt: "Sum this up", files: ["https://www.youtube.com/watch?v=abc123"] });
    expect(chat.lastAsked().input[0]).toEqual({ type: "video", uri: "https://www.youtube.com/watch?v=abc123" });
  });

  test("text files become part of the question, and files Gemini can't read are refused", async () => {
    const add = async (name: string, body: string | Uint8Array<ArrayBuffer>, type: string) => {
      const { page } = (await call(chat.client, "upload_media")).data.upload;
      return (await (await fetch(`${page}/${name}`, { method: "PUT", body, headers: { "Content-Type": type } })).json()).id as string;
    };
    await call(chat.client, "ask_gemini", { prompt: "Sum it up", files: [await add("notes.txt", "Buy milk", "text/plain")] });
    expect(chat.lastAsked().input[0]).toEqual({ type: "text", text: "Contents of notes.txt:\n\nBuy milk" });
    const zip = await add("all.zip", new Uint8Array([0x50, 0x4b, 3, 4, 0]), "application/zip");
    expect(await call(chat.client, "ask_gemini", { prompt: "Open it", files: [zip] })).toMatchObject({ isError: true, text: expect.stringContaining("can't read all.zip") });
  });

  test("models and the account are described", async () => {
    expect((await call(chat.client, "list_models", { search: "lyria" })).text).toContain("lyria-4: Lyria 4");
    const { text } = await call(chat.client, "account");
    expect(text).toContain("ends in …AAAA");
    expect(text).toContain("not linked");
  });
});
