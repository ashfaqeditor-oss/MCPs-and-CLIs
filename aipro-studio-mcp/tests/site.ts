import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeStream } from "node:stream/web";
import { BlobsServer } from "@netlify/blobs/server";
import media, { config as mediaConfig } from "../netlify/edge-functions/media.ts";
import connect, { config as connectConfig } from "../netlify/functions/connect.mts";
import mcp, { config as mcpConfig } from "../netlify/functions/mcp.mts";
import upload, { config as uploadConfig } from "../netlify/functions/upload.mts";
import worker, { config as workerConfig } from "../netlify/functions/worker.mts";
import { forgetSecret } from "../src/crypto.ts";
import { FakeGoogle } from "./google.ts";

// Runs the whole site on this computer: the real functions and real storage, with a stand-in for
// Google. Netlify's own routing is small enough to copy.

type Handler = (request: Request) => Promise<Response | void>;
const ROUTES: { paths: string[]; background: boolean; handler: Handler }[] = (
  [
    [mcp, mcpConfig],
    [connect, connectConfig],
    [upload, uploadConfig],
    [worker, workerConfig],
    [media, mediaConfig],
  ] as [Handler, { path?: unknown; background?: boolean }][]
).map(([handler, config]) => ({ handler, paths: [config.path].flat() as string[], background: config.background ?? false }));

export class Site {
  origin = "";
  google = new FakeGoogle();
  /** Set to true to make the worker refuse every job. */
  broken = false;
  private blobs!: BlobsServer;
  private folder = "";
  private server: Server;
  private running = new Set<Promise<unknown>>();

  constructor() {
    this.server = createServer(async (incoming, outgoing) => {
      const response = await this.handle(
        new Request(`${this.origin}${incoming.url}`, {
          method: incoming.method,
          headers: Object.entries(incoming.headers).flatMap(([name, value]) => [value ?? []].flat().map((one): [string, string] => [name, one])),
          ...(!["GET", "HEAD"].includes(incoming.method!) && { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" }),
        } as RequestInit),
      ).catch((error) => {
        console.error(error);
        return new Response("The function crashed", { status: 500 });
      });
      outgoing.writeHead(response.status, [...response.headers].flat());
      if (response.body) Readable.fromWeb(response.body as NodeStream).on("error", () => outgoing.destroy()).pipe(outgoing);
      else outgoing.end();
    });
  }

  async start(port = 0): Promise<this> {
    this.folder = await mkdtemp(join(tmpdir(), "studio-"));
    this.blobs = new BlobsServer({ directory: this.folder, token: "test" });
    const address = `http://localhost:${(await this.blobs.start()).port}`;
    const context = { edgeURL: address, uncachedEdgeURL: address, siteID: "site", token: "test", primaryRegion: "us-east-2" };
    process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(context)).toString("base64");
    await this.google.start();
    process.env.STUDIO_TEST_GOOGLE = this.google.origin;
    forgetSecret();
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
    this.origin = `http://localhost:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await this.idle();
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
    await this.google.stop();
    await this.blobs.stop();
    await rm(this.folder, { recursive: true, force: true });
  }

  /** Waits until no background work is left. */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running]);
  }

  /** Names of the stored records that contain this text. */
  async findInStorage(text: string): Promise<string[]> {
    const entries = await readdir(this.folder, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
    const found = await Promise.all(files.map(async (file) => (await readFile(file)).includes(text)));
    return files.filter((_, i) => found[i]);
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/.netlify/images") return this.handle(new Request(new URL(url.searchParams.get("url")!, url)));
    const route = ROUTES.find(({ paths }) => paths.some((path) => (path.endsWith("/*") ? url.pathname.startsWith(path.slice(0, -1)) : url.pathname === path)));
    if (!route) return this.page(url.pathname);
    if (!route.background) return (await route.handler(request)) as Response;

    // Netlify answers at once and keeps working.
    if (this.broken) return new Response(null, { status: 500 });
    const work = route.handler(new Request(url, { method: "POST", body: await request.arrayBuffer() })).finally(() => this.running.delete(work));
    this.running.add(work);
    return new Response(null, { status: 202 });
  }

  private async page(path: string): Promise<Response> {
    const file = path === "/" ? "index.html" : path.slice(1);
    const type = { html: "text/html", png: "image/png", svg: "image/svg+xml" }[file.split(".").at(-1)!] ?? "text/plain";
    return readFile(new URL(`../public/${file}`, import.meta.url)).then(
      (bytes) => new Response(new Uint8Array(bytes), { headers: { "Content-Type": type } }),
      () => new Response("Not found", { status: 404 }),
    );
  }
}
