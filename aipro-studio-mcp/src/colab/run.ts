import { UserError } from "../errors.ts";
import { cleanMime, safeName, sniff } from "../filetypes.ts";
import type { ColabJob, Item } from "../library.ts";
import { loadMedia, type MediaFile, readLimited, saveMedia } from "../media.ts";
import type { JobTools } from "../worker.ts";
import { callColab, ColabError, type Execution, getFile, listRuntimes, listSpecs, putFile, type Runtime, type Spec } from "./api.ts";
import { colabUser } from "./link.ts";

const MB = 1024 * 1024;
const LARGEST_FILE = 200 * MB;
const MOST_FILES = 12;
const LONGEST_TEXT = 60_000;
/** Google says to repeat the identical call after one of these. */
const STILL_GOING = ["DEADLINE_EXCEEDED", "UNAVAILABLE"];

export async function runNotebook(item: Item, job: ColabJob, tools: JobTools): Promise<Partial<Item>> {
  const note = (change: Partial<ColabJob>) =>
    tools.save((current) => (current.job?.type === "colab" ? { ...current, job: { ...current.job, ...change } } : null));

  const runtime = await findRuntime(job, tools);
  const session = `${runtime.name}/sessions/${job.session}`;
  if (!job.prepared) {
    for (const { file, path } of job.inputs) await putFile(runtime, `content/${path}`, await loadMedia(file));
    await execute(tools, session, KEEP_FIGURES_OPEN);
    await note({ runtime: runtime.name, prepared: true });
  }

  const output = await execute(tools, session, job.code, job.executionId);
  const files = await collectFiles(item, job, session, tools);
  const problem = output.executionError;
  return {
    files,
    text: describe(output),
    settings: { ...item.settings, machine: describeSpec(runtime.runtimeSpec) },
    ...(problem && { status: "failed" as const, error: { message: `The code stopped with ${problem.name ?? "an error"}: ${(problem.value ?? "").slice(0, 400)}` } }),
  };
}

/** Uses a machine that is already running when one fits, because starting one is slow and limited. */
async function findRuntime(job: ColabJob, tools: JobTools): Promise<Runtime> {
  const user = colabUser(tools.uid, tools.key);
  const running = await listRuntimes(user);
  const chosen = running.find(({ name }) => name === job.runtime);
  if (chosen) return chosen;
  const fits = running.find(({ runtimeSpec }) => !job.accelerator || runtimeSpec?.accelerator.toUpperCase() === job.accelerator.toUpperCase());
  if (fits) return fits;
  const runtimeSpec = await pickSpec(job.accelerator ?? "NONE", tools);
  return repeat(tools, () =>
    callColab<Runtime>(user, "create_runtime", { runtime: { runtimeSpec }, requestId: job.requestId }, Math.min(tools.timeLeft(), 620_000)),
  );
}

async function pickSpec(accelerator: string, tools: JobTools): Promise<Spec> {
  const specs = (await listSpecs(colabUser(tools.uid, tools.key))).filter((spec) => spec.eligible);
  const matches = specs.filter(({ key }) => key.accelerator.toUpperCase() === accelerator.toUpperCase());
  const spec = matches.find(({ key }) => key.shape === "SHAPE_STANDARD") ?? matches[0];
  if (spec) return spec.key;
  const offered = [...new Set(specs.map(({ key }) => key.accelerator).filter((name) => name !== "NONE"))];
  throw new UserError(
    `Your Colab plan doesn't offer ${accelerator}.`,
    offered.length ? `You can use: ${offered.join(", ")}, or no GPU.` : "Run it without a GPU instead.",
  );
}

export const describeSpec = (spec?: Spec): string => (!spec || spec.accelerator === "NONE" ? "CPU" : spec.accelerator);

const execute = (tools: JobTools, session: string, code: string, executionId: string = crypto.randomUUID()): Promise<Execution> =>
  repeat(tools, () => callColab<Execution>(colabUser(tools.uid, tools.key), "execute_code", { session, code, executionId }, Math.min(tools.timeLeft(), 620_000)));

async function repeat<T>(tools: JobTools, attempt: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof ColabError) || !STILL_GOING.includes(error.code)) throw error;
      await tools.pause(3_000);
    }
  }
}

/** Colab only sends text back, so plots are left open and saved as pictures afterwards. */
const KEEP_FIGURES_OPEN = `
try:
    from matplotlib_inline.config import InlineBackend
    InlineBackend.instance().close_figures = False
except Exception:
    pass
`;

const findFiles = (run: string, patterns: string[]): string => `
def _studio_files(patterns, run):
    import glob, json, os, sys
    found = []
    plt = sys.modules.get("matplotlib.pyplot")
    if plt:
        os.makedirs("/content/.studio", exist_ok=True)
        for i, number in enumerate(plt.get_fignums(), 1):
            path = f"/content/.studio/{run}-plot-{i}.png"
            plt.figure(number).savefig(path, dpi=150, bbox_inches="tight")
            found.append(path)
        plt.close("all")
    for pattern in patterns:
        found += sorted(p for p in glob.glob(os.path.join("/content", pattern), recursive=True) if os.path.isfile(p))
    print(json.dumps([{"path": p, "size": os.path.getsize(p)} for p in dict.fromkeys(found)]))

import json as _json
_studio_files(_json.loads(${JSON.stringify(JSON.stringify(patterns))}), ${JSON.stringify(run)})
del _studio_files, _json
`;

async function collectFiles(item: Item, job: ColabJob, session: string, tools: JobTools): Promise<MediaFile[]> {
  const listing = await execute(tools, session, findFiles(item.id, job.outputs));
  if (listing.executionError) throw new UserError(`The code ran, but its files couldn't be read: ${listing.executionError.value ?? "unknown error"}`);
  const found = JSON.parse(listing.stdout?.trim().split("\n").at(-1) || "[]") as { path: string; size: number }[];
  const wanted = found.filter(({ size }) => size > 0 && size <= LARGEST_FILE).slice(0, MOST_FILES);
  if (wanted.length === 0) return [];

  // The machine's access token lasts an hour, so get a new one after a long run.
  const runtime = await callColab<Runtime>(colabUser(tools.uid, tools.key), "get_runtime", { name: session.split("/sessions/")[0] });
  const files: MediaFile[] = [];
  for (const { path } of wanted) {
    const bytes = await readLimited(await getFile(runtime, path), LARGEST_FILE);
    const mime = sniff(bytes) ?? mimeFromName(path);
    files.push(await saveMedia(bytes, mime, safeName(path.slice(path.lastIndexOf("/") + 1), mime)));
  }
  return files;
}

const mimeFromName = (path: string): string => {
  const ending = /\.(csv|txt|json|md|log|py)$/i.exec(path)?.[1]?.toLowerCase();
  if (!ending) return cleanMime("");
  return { csv: "text/csv", json: "application/json" }[ending] ?? "text/plain";
};

function describe({ stdout, stderr, result, executionError }: Execution): string | undefined {
  const parts = [
    stdout?.trimEnd(),
    result && `Result: ${result}`,
    executionError?.traceback?.length ? stripColors(executionError.traceback.join("\n")) : undefined,
    stderr?.trim() && `Messages:\n${trimMiddle(stderr.trim(), 4_000)}`,
  ];
  return trimMiddle(parts.filter(Boolean).join("\n\n"), LONGEST_TEXT) || undefined;
}

const stripColors = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, "");

/** Keeps the start and the end, where the useful parts of a log usually are. */
export function trimMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 4);
  return `${text.slice(0, head)}\n… ${text.length - max} characters left out …\n${text.slice(text.length - (max - head))}`;
}
