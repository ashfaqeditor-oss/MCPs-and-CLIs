import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { explain } from "../errors.ts";
import type { FileView, ItemView } from "../view.ts";
import { h, type Icon, icon, readableSize, sleep } from "./dom.ts";
import { uploadFile } from "./uploader.ts";

// The card that chat apps show under a result. It draws what the tool returned, and keeps asking
// the server until unfinished work is done.

interface Shelf {
  items: ItemView[];
  next?: string;
  total: number;
}
interface ToolReply {
  content?: { type: string; text?: string }[];
  structuredContent?: { item?: ItemView; upload?: { page: string } } & Partial<Shelf>;
  isError?: boolean;
}
type Kind = ItemView["kind"];

const root = document.querySelector("main")!;
const app = new App({ name: "AI Pro Studio player", version: "1.0.0" }, { availableDisplayModes: ["inline", "fullscreen"] });
const can = () => app.getHostCapabilities() ?? {};

/** Above this, the browser downloads the file itself instead of passing it through the chat app. */
const LARGEST_HANDOVER = 25 * 1024 * 1024;
/** Chat apps cut off tall cards, so the library starts small. */
const FIRST_TILES = 6;
const OUTPUT_LINES = 14;

const WORK: Record<Kind, { doing: string; takes: string; icon: Icon }> = {
  image: { doing: "Making your image", takes: "usually under a minute", icon: "image" },
  video: { doing: "Making your video", takes: "usually one to five minutes", icon: "play" },
  music: { doing: "Writing your song", takes: "usually one to three minutes", icon: "music" },
  speech: { doing: "Recording the voice", takes: "usually under a minute", icon: "speech" },
  colab: { doing: "Running your code", takes: "starting a machine can take a minute", icon: "colab" },
  upload: { doing: "Adding your file", takes: "almost done", icon: "file" },
};
const KIND_OF_TOOL: Record<string, Kind> = {
  generate_image: "image",
  upscale_image: "image",
  generate_video: "video",
  edit_video: "video",
  generate_music: "music",
  generate_speech: "speech",
  colab_run: "colab",
};

// ---------------------------------------------------------------- screens

/** Only the newest screen may change the page. */
let screen = {};
function show(...children: (Node | string | false | undefined)[]): void {
  screen = {};
  root.replaceChildren(...children.filter((child): child is Node | string => Boolean(child)));
}

const showMessage = (text: string, bad = false): void => show(h("p", bad ? { class: "bad", role: "alert" } : {}, text));

function showWaiting(kind: Kind, shape: string | undefined, since: number): void {
  const { doing, takes } = WORK[kind];
  const clock = h("span", { class: "clock", "aria-hidden": "true" });
  const visual = kind === "image" || kind === "video";
  show(
    h(
      "div",
      { class: visual ? "stage waiting" : "stage waiting low", style: visual ? shapeStyle(shape, kind) : undefined },
      h("div", { role: "status" }, h("strong", {}, doing), h("span", { class: "soft" }, takes)),
      clock,
    ),
  );
  const me = screen;
  const tick = () => {
    if (screen !== me) return clearInterval(timer);
    const seconds = Math.max(0, Math.round((Date.now() - since) / 1000));
    clock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  const timer = setInterval(tick, 1000);
  tick();
}

/** Holds the space a picture will need, so the chat doesn't jump when it arrives. */
function shapeStyle(shape: string | undefined, kind: Kind): string {
  const [width, height] = (/^\d+:\d+$/.test(shape ?? "") ? shape! : kind === "video" ? "16:9" : "1:1").split(":");
  return `aspect-ratio: ${width} / ${height}`;
}

function showItem(item: ItemView, back?: () => void): void {
  if (item.status === "queued" || item.status === "working") {
    showWaiting(item.kind, item.settings.shape, Date.parse(item.created));
    void watch(item);
    return;
  }

  const pictures = item.files.filter(({ kind }) => kind === "image" || kind === "video");
  const sounds = item.files.filter(({ kind }) => kind === "audio");
  const others = item.files.filter(({ kind }) => kind === "document");
  const main = pictures.length ? pictures : sounds;
  const status = h("p", { class: "soft small", role: "status" });
  const buttons = h("div", { class: "buttons" });
  const stage = h("div", { class: pictures.length ? "stage" : "sound" });
  const thumbs = h("div", { class: "thumbs", role: "group", "aria-label": "Versions" });

  const choose = (index: number) => {
    const file = main[index]!;
    stage.replaceChildren(media(file, item), ...(pictures.length && canExpand() ? [expandButton()] : []));
    [...thumbs.children].forEach((thumb, i) => thumb.setAttribute("aria-pressed", String(i === index)));
    const id = main.length > 1 ? `${item.id}#${item.files.indexOf(file) + 1}` : item.id;
    buttons.replaceChildren(downloadButton(file, status), ...nextStep(item, file, id, status));
  };
  if (main.length > 1) {
    thumbs.append(
      ...main.map((file, i) =>
        h("button", { type: "button", "aria-label": `Version ${i + 1} of ${main.length}`, onclick: () => choose(i) }, thumbnail(file, item.kind)),
      ),
    );
  }
  if (main.length) choose(0);

  const details = Object.entries(item.settings).map(([name, value]) => (name === "session" ? `session ${value}` : value));
  show(
    back && h("button", { type: "button", class: "back", onclick: back }, icon("back"), "Library"),
    main.length > 0 && stage,
    main.length > 1 && thumbs,
    h("h1", {}, item.title),
    details.length > 0 && item.status === "done" && h("p", { class: "soft small" }, details.join(" · ")),
    item.error && h("p", { class: "bad", role: "alert" }, explain(item.error)),
    words(item, main.length > 0),
    ...others.map((file) => fileRow(file, status)),
    main.length > 0 && buttons,
    status,
  );
}

function media(file: FileView, item: ItemView): HTMLElement {
  if (file.kind === "audio") return h("audio", { src: file.url, controls: true, preload: "metadata", "aria-label": item.title });
  // The tiny time offset makes iPhones show the first frame instead of an empty box.
  if (file.kind === "video") {
    return h("video", {
      src: `${file.url}#t=0.01`,
      controls: true,
      playsinline: true,
      preload: "metadata",
      "aria-label": item.title,
      style: shapeStyle(item.settings.shape, "video"),
    });
  }
  const image = h("img", { src: file.preview ?? file.url, alt: item.prompt.slice(0, 300) || item.title, style: shapeStyle(item.settings.shape, "image") });
  image.addEventListener("load", () => image.removeAttribute("style"));
  // If the smaller copy can't be made, use the picture itself.
  image.addEventListener("error", () => (image.src = file.url), { once: true });
  return image;
}

function thumbnail(file: FileView | undefined, kind: Kind): Node {
  if (file?.kind === "image") {
    const image = h("img", { src: file.preview?.replace(/w=\d+/, "w=320") ?? file.url, alt: "", loading: "lazy" });
    image.addEventListener("error", () => (image.src = file.url), { once: true });
    return image;
  }
  if (file?.kind === "video") return h("video", { src: `${file.url}#t=0.01`, preload: "metadata", muted: true, playsinline: true, tabindex: -1 });
  return icon(file?.kind === "audio" && kind !== "speech" ? "music" : WORK[kind].icon);
}

/** Lyrics and notebook output. Long output starts folded, because chat apps cut off tall cards. */
function words({ kind, text, files }: ItemView, hasMedia: boolean): Node | false {
  if (!text) return false;
  if (kind === "music") return h("details", {}, h("summary", {}, "Lyrics and notes"), h("p", { class: "prose" }, text));
  if (kind !== "colab") return !hasMedia && files.length === 0 && h("p", { class: "prose" }, text);

  const lines = text.split("\n");
  const output = h("pre", { tabindex: 0, "aria-label": "Output" }, lines.slice(-OUTPUT_LINES).join("\n"));
  if (lines.length <= OUTPUT_LINES) return output;
  const more = h("button", { type: "button", class: "link", onclick: () => (output.replaceChildren(text), more.remove()) }, `Show all ${lines.length} lines`);
  return h("div", {}, more, output);
}

const fileRow = (file: FileView, status: HTMLElement): HTMLElement =>
  h("div", { class: "row" }, icon("file"), h("span", {}, file.name, h("span", { class: "soft small" }, ` ${readableSize(file.size)}`)), downloadButton(file, status, true));

// ---------------------------------------------------------------- buttons

function downloadButton(file: FileView, status: HTMLElement, quiet = false): HTMLButtonElement {
  const button = h("button", { type: "button", class: quiet ? "" : "main", "aria-label": quiet ? `Download ${file.name}` : undefined }, "Download");
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "";
    try {
      if (!can().downloadFile || file.size > LARGEST_HANDOVER) {
        await app.openLink({ url: file.download });
      } else {
        button.textContent = "Preparing…";
        const blob = await toBase64(await (await fetch(file.url)).blob());
        const resource = { uri: `file:///${encodeURIComponent(file.name)}`, mimeType: file.mime, blob };
        await app.downloadFile({ contents: [{ type: "resource", resource }] }, { timeout: 600_000 });
      }
    } catch {
      status.replaceChildren("The download didn't start. ", h("button", { type: "button", class: "link", onclick: () => void app.openLink({ url: file.download }) }, "Open the file instead"));
    }
    button.textContent = "Download";
    button.disabled = false;
  });
  return button;
}

const toBase64 = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

/** One suggestion for what to do next, sent as the person's own message. */
function nextStep(item: ItemView, file: FileView, id: string, status: HTMLElement): HTMLElement[] {
  if (!can().message) return [];
  const step = file.kind === "image" ? ["Turn into video", `Turn ${id} into a video.`] : item.kind === "video" ? ["Extend", `Extend ${id}: continue the scene.`] : null;
  if (!step) return [];
  const send = async () => {
    const reply = await app.sendMessage({ role: "user", content: [{ type: "text", text: step[1]! }] }).catch(() => ({ isError: true }));
    status.textContent = reply.isError ? "The message wasn't sent." : "";
  };
  return [h("button", { type: "button", onclick: () => void send() }, step[0])];
}

const canExpand = (): boolean => app.getHostContext()?.availableDisplayModes?.includes("fullscreen") ?? false;
const isFull = (): boolean => document.documentElement.dataset.mode === "fullscreen";

function expandButton(): HTMLButtonElement {
  const button = h("button", {
    type: "button",
    class: "expand",
    onclick: async () => {
      const { mode } = await app.requestDisplayMode({ mode: isFull() ? "inline" : "fullscreen" });
      setMode(mode);
    },
  });
  labelExpand(button);
  return button;
}

function labelExpand(button: Element): void {
  button.replaceChildren(icon(isFull() ? "shrink" : "expand"));
  button.setAttribute("aria-label", isFull() ? "Back to the chat" : "Full screen");
}

function setMode(mode: string): void {
  document.documentElement.dataset.mode = mode;
  document.querySelectorAll(".expand").forEach(labelExpand);
}

// ---------------------------------------------------------------- library

function showShelf(shelf: Shelf, open = false): void {
  if (shelf.items.length === 0) return showMessage("Nothing here yet. Ask for an image, a video or a song.");
  const visible = open || isFull() ? shelf.items : shelf.items.slice(0, FIRST_TILES);
  const date = new Intl.DateTimeFormat(app.getHostContext()?.locale, { day: "numeric", month: "short" });
  const tiles = visible.map((item) => {
    const state = item.status === "done" ? date.format(new Date(item.created)) : item.status === "failed" ? "Failed" : "In progress";
    return h(
      "button",
      { type: "button", class: "tile", onclick: () => showItem(item, () => showShelf(shelf, open)) },
      h("span", { class: "thumb" }, thumbnail(item.files[0], item.kind)),
      h("span", { class: "name" }, item.title),
      h("span", { class: "soft small" }, state),
    );
  });

  const more = h("button", { type: "button" }, visible.length < shelf.items.length ? `Show all ${shelf.items.length}` : "Show older");
  more.addEventListener("click", async () => {
    if (visible.length < shelf.items.length) {
      if (canExpand()) setMode((await app.requestDisplayMode({ mode: "fullscreen" })).mode);
      return showShelf(shelf, true);
    }
    more.disabled = true;
    const older = await ask("list_generations", { before: shelf.next, limit: 24 }).catch(() => undefined);
    more.disabled = false;
    if (older?.items) showShelf({ items: [...shelf.items, ...older.items], next: older.next, total: shelf.total }, true);
  });
  const hasMore = visible.length < shelf.items.length || (shelf.next && can().serverTools);
  show(h("div", { class: "grid" }, ...tiles), hasMore ? h("div", { class: "buttons" }, more) : undefined);
}

// ---------------------------------------------------------------- uploads

function showUpload(page: string): void {
  const list = h("ul", { class: "files", "aria-live": "polite" });
  const input = h("input", { type: "file", multiple: true, class: "hidden" });
  const drop = h("label", { class: "drop" }, input, h("strong", {}, "Choose files"), h("span", { class: "soft small" }, "or drop them here. Pictures, video, audio or PDF, up to 200 MB."));
  const added: string[] = [];

  const addAll = async (files: File[]) => {
    for (const file of files) {
      const state = h("span", { class: "soft small" }, "0%");
      const row = h("li", {}, h("span", {}, file.name), state);
      list.append(row);
      try {
        const { id, name } = await uploadFile(page, file, (part) => (state.textContent = `${Math.round(part * 100)}%`));
        state.textContent = "Added";
        added.push(`${name} is ${id}`);
      } catch (error) {
        state.textContent = "Not added";
        row.append(h("span", { class: "bad" }, error instanceof Error ? error.message : "The upload failed."));
      }
    }
    if (added.length) await tellChat(`The person added files with the upload box: ${added.join(", ")}.`);
  };
  input.addEventListener("change", () => {
    void addAll([...(input.files ?? [])]);
    input.value = "";
  });
  drop.addEventListener("dragover", (event) => {
    event.preventDefault();
    drop.classList.add("over");
  });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (event) => {
    event.preventDefault();
    drop.classList.remove("over");
    void addAll([...(event.dataTransfer?.files ?? [])]);
  });
  show(drop, list, h("p", { class: "soft small" }, "Trouble here? ", h("button", { type: "button", class: "link", onclick: () => void app.openLink({ url: page }) }, "Open the upload page")));
}

// ---------------------------------------------------------------- talking to the server and the chat

async function ask(name: string, args: Record<string, unknown>): Promise<NonNullable<ToolReply["structuredContent"]>> {
  const reply = (await app.callServerTool({ name, arguments: args })) as ToolReply;
  if (reply.isError || !reply.structuredContent) throw new Error(textOf(reply));
  return reply.structuredContent;
}

const textOf = (reply: ToolReply): string => reply.content?.map((part) => part.text ?? "").join("\n").trim() || "No details were given.";

/** Lets the chat know what happened here. It reads this with the person's next message. */
const tellChat = async (text: string): Promise<void> => {
  if (can().updateModelContext) await app.updateModelContext({ content: [{ type: "text", text }] }).catch(() => undefined);
};

/** Checks on unfinished work, more slowly as time passes, and only while someone can see the card. */
async function watch(item: ItemView): Promise<void> {
  const me = screen;
  if (!can().serverTools) return;
  let failures = 0;
  for (let wait = 3_000; ; wait = Math.min(wait * 1.15, 9_000)) {
    await sleep(wait);
    while (document.hidden && screen === me) await sleep(1_000);
    if (screen !== me) return;
    try {
      const { item: latest } = await ask("get_generation", { id: item.id, wait_seconds: 0 });
      failures = 0;
      if (screen !== me || !latest || latest.status === "queued" || latest.status === "working") continue;
      showItem(latest);
      const outcome = latest.status === "done" ? `is ready: ${latest.files.map(({ url }) => url).join(" ")}` : `failed: ${latest.error?.message ?? "no reason given"}`;
      return void tellChat(`${latest.id} ${outcome}`);
    } catch {
      if (++failures < 6 || screen !== me) continue;
      return show(
        h("p", { role: "alert" }, "Can't reach AI Pro Studio right now. Your file may still be on its way."),
        h("div", { class: "buttons" }, h("button", { type: "button", onclick: () => showItem(item) }, "Check again")),
      );
    }
  }
}

function follow(context: McpUiHostContext | undefined): void {
  if (!context) return;
  if (context.theme) applyDocumentTheme(context.theme);
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
  if (context.styles?.css?.fonts) applyHostFonts(context.styles.css.fonts);
  if (context.displayMode) setMode(context.displayMode);
  if (context.safeAreaInsets) {
    const { top, right, bottom, left } = context.safeAreaInsets;
    document.body.style.padding = [top, right, bottom, left].map((inset) => `${inset + 12}px`).join(" ");
  }
}

app.ontoolinput = ({ arguments: args }) => {
  const kind = KIND_OF_TOOL[app.getHostContext()?.toolInfo?.tool.name ?? ""];
  if (kind) showWaiting(kind, typeof args?.shape === "string" ? args.shape : undefined, Date.now());
};
app.ontoolresult = (result) => {
  const reply = result as ToolReply;
  const { item, items, next, total, upload } = reply.structuredContent ?? {};
  if (item) showItem(item);
  else if (items) showShelf({ items, next, total: total ?? items.length });
  else if (upload) showUpload(upload.page);
  else showMessage(textOf(reply), reply.isError);
};
app.ontoolcancelled = () => showMessage("Stopped. If it had already started, it will still appear in your library.");
app.onhostcontextchanged = follow;
app.onteardown = () => {
  show();
  return {};
};

await app.connect();
follow(app.getHostContext());
