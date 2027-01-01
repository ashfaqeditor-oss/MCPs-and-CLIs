import { inSeconds, seal, unseal } from "./crypto.ts";
import { describeError, explain, UserError } from "./errors.ts";
import { safeName } from "./filetypes.ts";
import { uploadPageScript } from "./generated/upload-page.ts";
import { CORS, json, preflight } from "./http.ts";
import { addUpload, addUploaded, checkType } from "./inputs.ts";
import { type MediaFile, newMediaId, partCount, savePart } from "./media.ts";
import { page, problemPage } from "./pages.ts";
import { PART_BYTES } from "./parts.ts";
import { mediaStore } from "./stores.ts";

const MB = 1024 * 1024;
const LARGEST = 200 * MB;
/** Netlify passes files to functions as text, which limits one request to about 4.5 MB. */
const LARGEST_AT_ONCE = 4.4 * MB;

interface Upload {
  uid: string;
  file: MediaFile;
}

/** Lets whoever holds the link add files to one person's library for two hours, and nothing else. */
export const uploadTicket = (uid: string): Promise<string> => seal("upload", { uid, exp: inSeconds(2 * 60 * 60) });

export async function handleUpload(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  const url = new URL(request.url);
  const [, , ticket = "", name] = url.pathname.split("/");
  const owner = await unseal<{ uid: string }>("upload", ticket);
  if (!owner) {
    if (request.method === "GET") return problemPage("This upload link has expired.", "Go back to your chat and ask for a new one.", 410);
    return json({ error: "This upload link has expired. Ask for a new one in the chat." }, 410);
  }
  if (request.method === "GET") return uploadPage();

  try {
    if (request.method === "PUT" && url.searchParams.has("part")) return await receivePart(request, url);
    if (request.method === "PUT") return await receiveWhole(request, url, owner.uid, name);
    if (request.method === "POST") return await control(request, owner.uid);
    return json({ error: "Method not allowed" }, 405, { Allow: "GET, PUT, POST, OPTIONS" });
  } catch (error) {
    return json({ error: explain(describeError(error)) }, error instanceof UserError ? 400 : 500);
  }
}

/** Small files arrive in one request, which also makes `curl -T` work. */
async function receiveWhole(request: Request, url: URL, uid: string, name?: string): Promise<Response> {
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length === 0) throw new UserError("The file is empty.");
  if (bytes.length > LARGEST_AT_ONCE) throw new UserError("Files over 4 MB need the upload page.", `Open ${url.origin}${url.pathname.split("/").slice(0, 3).join("/")} in a browser.`);
  const item = await addUpload(uid, bytes, request.headers.get("content-type") ?? "", readName(name));
  return json({ id: item.id, name: item.files[0]?.name });
}

function readName(name = ""): string {
  try {
    return decodeURIComponent(name) || "upload";
  } catch {
    return "upload";
  }
}

/** Bigger files: ask for a place, send the parts, then finish. */
async function control(request: Request, uid: string): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { name?: string; type?: string; size?: number; head?: string; upload?: string };

  if (body.upload) {
    const { file } = await openUpload(body.upload);
    const store = mediaStore();
    const first = await store.get(`${file.id}/0`, { type: "arrayBuffer" });
    const rest = await Promise.all(Array.from({ length: partCount(file.size) - 1 }, (_, i) => store.getMetadata(`${file.id}/${i + 1}`)));
    if (!first || rest.includes(null)) throw new UserError("Part of the file is missing.", "Send it again.");
    if (checkType(new Uint8Array(first), file.mime) !== file.mime) throw new UserError("The file changed while it was being sent.", "Send it again.");
    const item = await addUploaded(uid, file);
    return json({ id: item.id, name: file.name });
  }

  const size = Number(body.size);
  if (!Number.isInteger(size) || size <= 0) throw new UserError("The file is empty.");
  if (size > LARGEST) throw new UserError(`Files can be up to ${LARGEST / MB} MB.`);
  const mime = checkType(new Uint8Array(Buffer.from(body.head ?? "", "base64")), body.type ?? "");
  const file: MediaFile = { id: newMediaId(), mime, size, name: safeName(body.name ?? "upload", mime) };
  return json({ upload: await seal("upload-file", { uid, file, exp: inSeconds(2 * 60 * 60) }), parts: partCount(size), partBytes: PART_BYTES });
}

async function receivePart(request: Request, url: URL): Promise<Response> {
  const { file } = await openUpload(url.searchParams.get("upload") ?? "");
  const index = Number(url.searchParams.get("part"));
  if (!Number.isInteger(index) || index < 0 || index >= partCount(file.size)) throw new UserError("That part doesn't belong to this file.");
  const bytes = new Uint8Array(await request.arrayBuffer());
  const expected = Math.min(PART_BYTES, file.size - index * PART_BYTES);
  if (bytes.length !== expected) throw new UserError("A part arrived incomplete.", "Send it again.");
  await savePart(file, index, bytes);
  return new Response(null, { status: 204, headers: CORS });
}

async function openUpload(text: string): Promise<Upload> {
  const upload = await unseal<Upload>("upload-file", text);
  if (!upload) throw new UserError("This upload has expired.", "Start it again.");
  return upload;
}

const uploadPage = (): Response =>
  page({
    title: "Add files",
    script: uploadPageScript,
    connect: ["'self'"],
    body: `
      <h1>Add files for your chat</h1>
      <p>Pictures, video, audio, PDF or text, up to ${LARGEST / MB} MB each.</p>
      <label class="drop" id="drop">
        <input type="file" id="files" multiple class="hidden">
        <strong>Choose files</strong>
        <span>or drop them here</span>
      </label>
      <ul class="files" id="list" aria-live="polite"></ul>
      <p id="done" class="note hidden">Done. Go back to your chat and say what to do with them.</p>
      <noscript><p class="problem">This page needs JavaScript to send files.</p></noscript>`,
  });
