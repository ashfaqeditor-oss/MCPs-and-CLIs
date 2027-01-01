import { z } from "zod";
import { callColab, listRuntimes } from "../colab/api.ts";
import { colabUser, linkTicket } from "../colab/link.ts";
import { describeSpec } from "../colab/run.ts";
import { resolveInputs } from "../inputs.ts";
import { newItem } from "../library.ts";
import { addTool, follow, itemResult, launch, titleFrom, type Toolbox, words } from "./common.ts";

const SHORT_WAIT = 40;
const TIERS: Record<string, string> = {
  SUBSCRIPTION_TIER_FREE: "Free",
  SUBSCRIPTION_TIER_PRO: "Pro",
  SUBSCRIPTION_TIER_PRO_PLUS: "Pro+",
};

export function addColabTools(toolbox: Toolbox): void {
  const { caller } = toolbox;
  const colab = colabUser(caller.uid, caller.key);

  addTool(toolbox, "connect_colab", {
    title: "Link Google Colab",
    description: "Gives the person a private page to link their Google account for Colab. Needed once before colab_run. Also use it when the Colab sign-in has expired.",
    readOnly: true,
    openWorld: false,
    input: z.object({}),
    async run() {
      const link = `${caller.origin}/colab/link?t=${await linkTicket(caller.uid, caller.key)}`;
      return words(`Give the person this link. It explains each step, works for one hour and is only for them: ${link}`);
    },
  });

  addTool(toolbox, "colab_run", {
    title: "Run Python in Colab",
    description:
      "Runs Python on a Google Colab machine in the person's own account, with a GPU if needed. Variables stay between runs in the same session. " +
      "Plots are saved as pictures by themselves, and files named in `save_files` come back to the library. Files go in and out of /content. Long runs carry on in the background.",
    viewer: true,
    destructive: true,
    input: z.object({
      code: z.string().min(1).max(200_000).describe("Python. Start a line with ! for shell commands such as !pip install."),
      gpu: z.string().max(20).optional().describe("T4, L4 or A100, or NONE for no GPU. These use the person's Colab units. Leave out to use any machine already running."),
      files: z.array(z.string().max(2000)).max(20).optional().describe("Library IDs or https links to copy into /content first."),
      save_files: z.array(z.string().max(300)).max(20).optional().describe("Files to bring back, such as result.mp4 or out/*.png."),
      session: z
        .string()
        .regex(/^[a-z]([a-z0-9-]{0,40}[a-z0-9])?$/, "Use lowercase letters, digits and hyphens.")
        .default("studio")
        .describe("Use another name to start with a clean slate."),
      title: z.string().max(80).optional(),
    }),
    async run({ code, gpu, files, save_files, session, title }) {
      await colab(); // Fails early, with help, when Colab isn't linked.
      const inputs = await resolveInputs(caller, files, ["image", "video", "audio", "document"]);
      const item = newItem("colab", {
        prompt: code,
        title: titleFrom(title ?? firstComment(code) ?? "Notebook run"),
        settings: { session },
        job: {
          type: "colab",
          code,
          accelerator: gpu,
          session,
          inputs: inputs.map(({ file }) => ({ file, path: file.name })),
          outputs: save_files ?? [],
          requestId: crypto.randomUUID(),
          executionId: crypto.randomUUID(),
        },
      });
      await launch(caller, item);
      return itemResult(caller, (await follow(caller, item.id, SHORT_WAIT)) ?? item);
    },
  });

  addTool(toolbox, "colab_status", {
    title: "Show Colab machines",
    description: "Shows the person's Colab plan and the machines that are running. Running GPUs use up Colab units.",
    readOnly: true,
    input: z.object({}),
    async run() {
      const [runtimes, { tier }] = await Promise.all([listRuntimes(colab), callColab<{ tier?: string }>(colab, "get_subscription", {})]);
      const lines = runtimes.map(({ name, runtimeSpec }) => `${name}: ${describeSpec(runtimeSpec)}`);
      return words([`Colab plan: ${TIERS[tier ?? ""] ?? "unknown"}`, lines.length ? "Running:" : "No machines are running.", ...lines].join("\n"));
    },
  });

  addTool(toolbox, "colab_stop", {
    title: "Stop a Colab machine",
    description: "Stops a machine and erases everything on it. Files already saved to the library stay. Only use it when the person asks or is done with a GPU.",
    destructive: true,
    input: z.object({ machine: z.string().regex(/^runtimes\/[\w-]+$/).describe("The name from colab_status, such as runtimes/…") }),
    async run({ machine }) {
      await callColab(colab, "delete_runtime", { name: machine });
      return words(`Stopped ${machine}.`);
    },
  });
}

const firstComment = (code: string): string | undefined => /^\s*#\s*(.+)$/m.exec(code)?.[1];
