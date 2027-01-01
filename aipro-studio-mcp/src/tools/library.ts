import { z } from "zod";
import { UserError } from "../errors.ts";
import { isFinished, listItems, readItem, removeItem } from "../library.ts";
import { deleteMedia } from "../media.ts";
import { uploadTicket } from "../upload.ts";
import { viewItem } from "../view.ts";
import { addTool, follow, itemResult, type Toolbox, words } from "./common.ts";

const id = z.string().min(1).max(40).describe("An ID from the library, such as vid_…");

export function addLibraryTools(toolbox: Toolbox): void {
  const { caller } = toolbox;

  addTool(toolbox, "get_generation", {
    title: "Check on a generation",
    description:
      "Gets the state, files and links of something in the library. Waits for unfinished work, so call it once and not in a tight loop. If it's still being made, call it again.",
    readOnly: true,
    openWorld: false,
    input: z.object({
      id,
      wait_seconds: z.number().int().min(0).max(45).default(40).describe("How long to wait for unfinished work."),
    }),
    async run({ id, wait_seconds }) {
      const item = await follow(caller, id, wait_seconds);
      if (!item) throw new UserError(`There is no ${id} in the library.`, "Use list_generations to see what is there.");
      // A failed generation is still a successful check, and the player needs its details.
      return { ...(await itemResult(caller, item)), isError: false };
    },
  });

  addTool(toolbox, "list_generations", {
    title: "Show the library",
    description: "Shows the videos, images and uploads made or added here, newest first. Use it to find or reuse something.",
    viewer: true,
    readOnly: true,
    openWorld: false,
    input: z.object({
      kind: z.enum(["image", "video", "upload"]).optional(),
      limit: z.number().int().min(1).max(40).default(12),
      before: z.string().max(40).optional().describe("The `next` value of the last page, to see older items."),
    }),
    async run({ kind, limit, before }) {
      const page = await listItems(caller.uid, { kinds: kind && [kind], limit, before });
      const items = page.items.map((item) => viewItem(caller.origin, item));
      const lines = items.map(
        ({ id, title, status, created, files }) =>
          `${id} · ${title} · ${status === "done" ? created.slice(0, 16).replace("T", " ") : status}${files[0] ? ` · ${files[0].url}` : ""}`,
      );
      const note = items.length
        ? [`${items.length} of ${page.total}:`, ...lines, page.next && `For older ones, pass before "${page.next}".`].filter(Boolean).join("\n")
        : "Nothing here yet.";
      return { content: [{ type: "text", text: note }], structuredContent: { items, next: page.next, total: page.total, note } };
    },
  });

  addTool(toolbox, "delete_generation", {
    title: "Delete from the library",
    description: "Deletes an item and its files for good. Links to them stop working. Only use it when the person asks.",
    destructive: true,
    openWorld: false,
    input: z.object({ id }),
    async run({ id }) {
      const item = await readItem(caller.uid, id);
      if (!item) throw new UserError(`There is no ${id} in the library.`);
      await removeItem(caller.uid, id);
      await Promise.all(item.files.map(deleteMedia));
      return words(isFinished(item) ? `Deleted ${id}.` : `Deleted ${id} and stopped waiting for it. Google may still charge for work it had started.`);
    },
  });

  addTool(toolbox, "upload_media", {
    title: "Add a file",
    description:
      "Lets the person add their own pictures and clips, to edit or use as references. Files attached to the chat can't be read from here, so use this instead. " +
      "It shows an upload box; the new file's ID then appears in list_generations. If you can run commands, you can also send a file up to 4 MB yourself with the command it returns.",
    viewer: true,
    openWorld: false,
    input: z.object({}),
    async run() {
      const page = `${caller.origin}/upload/${await uploadTicket(caller.uid)}`;
      const note = [
        `Upload page, open for two hours: ${page}`,
        // Without a type, a file can arrive empty.
        `From a command line, for files up to 4 MB: curl -T "photo.jpg" -H "Content-Type: application/octet-stream" "${page}/photo.jpg"`,
        "When the person says it's done, find the file with list_generations and kind upload.",
      ].join("\n");
      return { content: [{ type: "text", text: note }], structuredContent: { upload: { page }, note } };
    },
  });
}
