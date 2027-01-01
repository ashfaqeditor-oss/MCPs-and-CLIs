import { expect, test } from "vitest";
import { openChat } from "./chat.ts";
import { OWNER } from "./google.ts";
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
      "delete_generation",
      "edit_video",
      "generate_image",
      "generate_video",
      "get_generation",
      "list_generations",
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

test("the account tool shows who is connected and whether Google agrees", async () => {
  const { text } = await call(chat.client, "account");
  expect(text).toContain(`Google account: ${OWNER.email}`);
  expect(text).toContain("Google sign-in: works");
  chat.google.apiOff = true;
  expect((await call(chat.client, "account")).text).toContain("Turn on the Gemini API");
  chat.google.apiOff = false;
});
