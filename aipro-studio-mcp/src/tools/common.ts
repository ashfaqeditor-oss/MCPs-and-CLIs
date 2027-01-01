import { setTimeout as pause } from "node:timers/promises";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { z } from "zod";
import { describeError, explain } from "../errors.ts";
import type { Caller } from "../inputs.ts";
import { createItem, isFinished, type Item, readItem, updateItem } from "../library.ts";
import { type ItemView, previewUrl, viewItem } from "../view.ts";
import { needsWorker, startWorker } from "../worker.ts";

export const VIEWER_URI = "ui://aipro-studio/viewer.html";

/** What every tool gets: the server to register on, and who is calling. */
export interface Toolbox {
  server: McpServer;
  caller: Caller;
}

interface ToolOptions<Input extends z.ZodObject> {
  title: string;
  description: string;
  input: Input;
  /** Shows the result in the player. */
  viewer?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  /** Reaches services outside this site. */
  openWorld?: boolean;
  run: (args: z.infer<Input>) => Promise<CallToolResult>;
}

/** Registers a tool whose problems reach the chat as a readable message instead of a crash. */
export function addTool<Input extends z.ZodObject>({ server }: Toolbox, name: string, options: ToolOptions<Input>): void {
  const { title, description, input, run, viewer, readOnly = false, destructive = false, openWorld = true } = options;
  const config = {
    title,
    description,
    inputSchema: input,
    annotations: { title, readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: openWorld },
  };
  const handler = async (args: z.infer<Input>): Promise<CallToolResult> => {
    try {
      return await run(args);
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: explain(describeError(error)) }] };
    }
  };
  if (viewer) registerAppTool(server, name, { ...config, _meta: { ui: { resourceUri: VIEWER_URI } } }, handler as never);
  else server.registerTool(name, config, handler as never);
}

/** Saves a job and hands it to the background worker. */
export async function launch(caller: Caller, item: Item): Promise<Item> {
  await createItem(caller.uid, item);
  await wake(caller, item);
  return item;
}

async function wake({ origin, uid, key }: Caller, item: Item): Promise<void> {
  try {
    await startWorker(origin, { uid, key, id: item.id });
  } catch (error) {
    console.error("Could not start the worker:", error);
    await updateItem(uid, item.id, (current) =>
      isFinished(current)
        ? null
        : { ...current, status: "failed", job: undefined, error: { message: "The work couldn't be started.", hint: "Nothing was charged. Try again." } },
    );
  }
}

/** Reads an item, waiting a while for it to finish. Restarts the work if its worker disappeared. */
export async function follow(caller: Caller, id: string, seconds: number): Promise<Item | null> {
  const end = Date.now() + seconds * 1000;
  let item = await readItem(caller.uid, id);
  if (item && needsWorker(item)) await wake(caller, item);
  for (let wait = 400; item && !isFinished(item) && Date.now() < end; wait = Math.min(wait * 1.4, 2_000)) {
    await pause(wait);
    item = await readItem(caller.uid, id);
  }
  return item;
}

const TAKES: Partial<Record<Item["kind"], string>> = {
  video: "Videos usually take one to five minutes.",
  music: "Songs usually take one to three minutes.",
};

/** Turns an item into a tool result: words for the model, data for the player, and small pictures the model can look at. */
export async function itemResult({ origin }: Caller, item: Item): Promise<CallToolResult> {
  const view = viewItem(origin, item);
  const pictures = item.kind === "image" || item.kind === "colab" ? await smallPictures(origin, item) : [];
  const note = describe(view);
  return {
    isError: item.status === "failed",
    content: [{ type: "text", text: note }, ...pictures],
    structuredContent: { item: view, note },
  };
}

function describe(view: ItemView): string {
  const { id, status, files, text, error } = view;
  if (status === "queued" || status === "working") {
    return [
      `${id} is being made. ${TAKES[view.kind] ?? "It should be ready soon."}`,
      "The player in the chat updates by itself, so don't start it again: that would be charged twice.",
      `To get the finished file, call get_generation with id "${id}".`,
    ].join(" ");
  }
  const lines = [
    status === "failed" ? `${id} failed: ${error ? explain(error) : "no reason given"}` : `${id} is ready.`,
    ...files.map((file, i) => `${files.length > 1 ? `${id}#${i + 1}` : file.name}: ${file.url}`),
  ];
  if (text) lines.push("", text.length > 20_000 ? `${text.slice(0, 20_000)}\n… the rest is in the library.` : text);
  if (files.length) lines.push("", "The player in the chat shows this. If the person's app has no player, give them the link. Anyone with the link can open it.");
  return lines.join("\n");
}

/** Chat apps drop results over about 150,000 characters, so keep these well below it. */
const PICTURE_BYTES = 80_000;

async function smallPictures(origin: string, item: Item): Promise<{ type: "image"; data: string; mimeType: string }[]> {
  const images = item.files.filter(({ mime }) => mime.startsWith("image/")).slice(0, 4);
  const width = [640, 512, 400, 360][images.length - 1] ?? 640;
  const pictures = await Promise.all(
    images.map(async (file) => {
      try {
        const response = await fetch(previewUrl(origin, file, `w=${width}&fm=jpg&q=60`), { signal: AbortSignal.timeout(8_000) });
        if (!response.ok || !response.headers.get("content-type")?.startsWith("image/jpeg")) return null;
        return Buffer.from(await response.arrayBuffer());
      } catch {
        return null; // The picture is a help, not a must: the link still works.
      }
    }),
  );
  let total = 0;
  return pictures.flatMap((bytes) => {
    if (!bytes || (total += bytes.length) > PICTURE_BYTES) return [];
    return [{ type: "image" as const, data: bytes.toString("base64"), mimeType: "image/jpeg" }];
  });
}

/** A short name taken from the prompt, for the library and the file. */
export function titleFrom(prompt: string, given?: string): string {
  const text = (given ?? prompt).replace(/\s+/g, " ").trim();
  const short = text.length > 60 ? text.slice(0, 60).replace(/\s\S*$/, "") : text;
  const title = short.replace(/[,.;:!?]+$/, "");
  return title ? `${title}${short === text ? "" : "…"}` : "Untitled";
}

export const words = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });
