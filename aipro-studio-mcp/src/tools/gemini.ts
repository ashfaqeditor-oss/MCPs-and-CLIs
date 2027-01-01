import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { readLinkWithKey } from "../colab/link.ts";
import { UserError } from "../errors.ts";
import {
  type ContentPart,
  createInteraction,
  getInteraction,
  GoogleError,
  hintFor,
  type Interaction,
  isWorking,
  listModels,
  readFailure,
  readOutput,
} from "../google/gemini.ts";
import { attachAll } from "../google/generate.ts";
import { MODELS } from "../google/requests.ts";
import { resolveInput } from "../inputs.ts";
import { listItems } from "../library.ts";
import { loadMedia } from "../media.ts";
import { addTool, type Toolbox, words } from "./common.ts";

/** Netlify ends a request after 60 seconds, so hand over a little before that. */
const WAIT_MS = 42_000;
const LONGEST_TEXT_FILE = 2 * 1024 * 1024;
const YOUTUBE = /^https:\/\/(www\.|m\.)?(youtube\.com\/(watch|shorts|live)|youtu\.be\/)/;

export function addGeminiTools(toolbox: Toolbox, client: string): void {
  const { caller } = toolbox;

  addTool(toolbox, "ask_gemini", {
    title: "Ask Gemini",
    description:
      "Asks Google's Gemini a question. Good for searching Google with sources, watching a YouTube video or an uploaded clip, listening to audio, reading PDFs and getting a second opinion. " +
      "To go on with the same conversation, pass the `conversation` from the last answer.",
    readOnly: true,
    input: z.object({
      prompt: z.string().min(1).max(200_000).optional().describe("The question or task. Leave out only when collecting a late answer."),
      files: z.array(z.string().max(2000)).max(20).optional().describe("Library IDs, public https links, or YouTube links to look at."),
      google_search: z.boolean().default(false).describe("Let Gemini search Google and cite its sources. Use it for anything recent."),
      thinking: z.enum(["low", "medium", "high"]).optional().describe("How hard to think. Leave out for the model's own choice."),
      instructions: z.string().max(20_000).optional().describe("The role or rules Gemini should follow."),
      conversation: z.string().max(400).optional().describe("The `conversation` value from an earlier answer."),
      late_answer: z.string().max(400).optional().describe("The `late_answer` value, when Gemini was still working."),
      model: z
        .string()
        .max(100)
        .optional()
        .describe(`Leave out for ${MODELS.chat}, which is fast. gemini-4-neon and gemini-4-carbon think more and cost more.`),
    }),
    async run(args) {
      let interaction: Interaction;
      if (args.late_answer) {
        interaction = await getInteraction(caller.key, args.late_answer);
      } else {
        if (!args.prompt) throw new UserError("Say what to ask.");
        const files = await Promise.all((args.files ?? []).map((file) => readable(file)));
        interaction = await ask({
          model: args.model ?? MODELS.chat,
          input: [...files, { type: "text", text: args.prompt }],
          ...(args.conversation && { previous_interaction_id: args.conversation }),
          ...(args.instructions && { system_instruction: args.instructions }),
          ...(args.google_search && { tools: [{ type: "google_search" }] }),
          ...(args.thinking && { generation_config: { thinking_level: args.thinking } }),
        });
      }

      const end = Date.now() + WAIT_MS;
      for (let wait = 700; isWorking(interaction) && Date.now() < end; wait = Math.min(wait * 1.3, 3_000)) {
        await pause(wait);
        interaction = await getInteraction(caller.key, interaction.id ?? "");
      }
      if (isWorking(interaction)) {
        const note = `Gemini is still working. Call ask_gemini again with only late_answer "${interaction.id}" to get the answer.`;
        return { content: [{ type: "text", text: note }], structuredContent: { late_answer: interaction.id, note } };
      }

      const { text, sources } = readOutput(interaction);
      if (!text) {
        const reason = readFailure(interaction) ?? `no answer (${interaction.status})`;
        throw new UserError(`Gemini didn't answer: ${reason}.`, hintFor(0, "", reason) ?? "Rephrase the question and try again.");
      }
      const list = sources.map(({ url, title }, i) => `${i + 1}. ${title ?? url}: ${url}`);
      const answer = [text, list.length && `Sources:\n${list.join("\n")}`].filter(Boolean).join("\n\n");
      return {
        content: [{ type: "text", text: `${answer}\n\nconversation: ${interaction.id}` }],
        structuredContent: { answer: text, sources, conversation: interaction.id, model: interaction.model },
      };
    },
  });

  async function readable(reference: string): Promise<ContentPart> {
    if (YOUTUBE.test(reference)) return { type: "video", uri: reference };
    const input = await resolveInput(caller, reference, ["image", "video", "audio", "document"]);
    const { file } = input;
    if (input.as === "document" && file.mime !== "application/pdf") {
      // Google takes PDFs as documents, but plain text only as part of the question.
      if (!/^text\/|json$/.test(file.mime)) throw new UserError(`Gemini can't read ${file.name}.`, "Use a PDF, or a text or CSV file.");
      if (file.size > LONGEST_TEXT_FILE) throw new UserError(`${file.name} is too long for Gemini.`, "Use a part of it, up to 2 MB.");
      return { type: "text", text: `Contents of ${file.name}:\n\n${new TextDecoder().decode(await loadMedia(file))}` };
    }
    const [part] = await attachAll(caller.key, [input]);
    return part!;
  }

  /** Background mode lets long answers outlast this request. Models without it answer directly. */
  async function ask(body: Record<string, unknown>): Promise<Interaction> {
    try {
      return await createInteraction(caller.key, { ...body, background: true }, WAIT_MS);
    } catch (error) {
      if (!(error instanceof GoogleError) || error.status !== 400 || !/background/i.test(error.detail)) throw error;
      return createInteraction(caller.key, body, WAIT_MS);
    }
  }

  addTool(toolbox, "list_models", {
    title: "List Google's models",
    description: "Shows the models this Gemini key can use, for the `model` setting of the other tools.",
    readOnly: true,
    input: z.object({ search: z.string().max(50).optional().describe("Part of a name, such as lyria, omni, banana or tts.") }),
    async run({ search }) {
      const models = (await listModels(caller.key))
        .map(({ name, displayName }) => ({ id: name.replace(/^models\//, ""), name: displayName }))
        .filter(({ id, name }) => !search || `${id} ${name}`.toLowerCase().includes(search.toLowerCase()));
      if (models.length === 0) return words(search ? `No model matches "${search}".` : "Google returned no models for this key.");
      const defaults = Object.entries({ text: MODELS.chat, images: MODELS.image, video: MODELS.video, music: MODELS.music, speech: MODELS.speech });
      return words(
        [
          ...models.map(({ id, name }) => (name ? `${id}: ${name}` : id)),
          "",
          `Used unless another is chosen: ${defaults.map(([use, id]) => `${use} ${id}`).join(", ")}.`,
        ].join("\n"),
      );
    },
  });

  addTool(toolbox, "account", {
    title: "Show this connection",
    description: "Shows which Gemini key is connected, how much is in the library, whether Colab is linked, and where to check spending or change the key.",
    readOnly: true,
    input: z.object({}),
    async run() {
      const [{ total }, colab] = await Promise.all([listItems(caller.uid, { limit: 1 }), readLinkWithKey(caller.uid, caller.key)]);
      return words(
        [
          `Connected from: ${client}`,
          `Gemini key: ends in …${caller.key.slice(-4)}`,
          `Library: ${total} ${total === 1 ? "item" : "items"}`,
          `Google Colab: ${colab ? `linked on ${new Date(colab.linkedAt).toISOString().slice(0, 10)}` : "not linked (use connect_colab)"}`,
          "",
          "Google charges generations to this key's project. Spending, limits and billing are in Google AI Studio: https://aistudio.google.com/",
          "Google AI Pro's credits inside the Flow and Gemini apps are separate and aren't used here.",
          "To change the key, disconnect this connector and connect it again. A different key starts a new library.",
        ].join("\n"),
      );
    },
  });
}
