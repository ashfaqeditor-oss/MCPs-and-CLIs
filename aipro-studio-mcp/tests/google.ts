import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for every Google service the server talks to. It keeps what it was sent, so tests can
// check the exact requests, and answers the way the real ones do.

export interface Sent {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}
type Part = Record<string, unknown> & { type: string };
type Step = { type: string; content?: Part[] };
interface Reply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/** The smallest files that pass for real ones. */
export const SAMPLES = {
  png: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQjw0AAAGbAN3PdOR3AAAAAElFTkSuQmCC", "base64"),
  mp4: Buffer.concat([Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"), Buffer.alloc(200, 7)]),
  mp3: Buffer.concat([Buffer.from("ID3\x04\0\0\0\0\0\0", "latin1"), Buffer.alloc(300, 1)]),
};

export class FakeGoogle {
  origin = "";
  sent: Sent[] = [];
  /** How many times a job says "still working" before it is done. */
  polls = 0;
  /** False for models that can't work in the background. */
  background = true;
  /** Problems for the next jobs to end with, after Google has accepted them. */
  failures: { code: string; message: string }[] = [];
  /** How many times a finished file says it isn't ready to download. */
  processing = 0;
  /** One-off answers, used before the normal ones. */
  next: ((sent: Sent) => Reply | undefined)[] = [];
  samples: { image: Buffer; video: Buffer; audio: Buffer } = { image: SAMPLES.png, video: SAMPLES.mp4, audio: SAMPLES.mp3 };
  /** What Python prints, by code. */
  python: (code: string) => object = () => ({ stdout: "" });
  machines: { name: string; runtimeSpec: object; connectionInfo: object }[] = [];
  machineFiles = new Map<string, Buffer>();

  private interactions = new Map<string, { failure?: object; model: string; steps: Step[]; left: number }>();
  private files = new Map<string, { bytes: Buffer; mime: string }>();
  private server: Server;
  private count = 0;

  constructor() {
    this.server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const raw = Buffer.concat(chunks);
        const type = request.headers["content-type"] ?? "";
        const body = type.includes("json") ? JSON.parse(raw.toString()) : type.includes("urlencoded") ? Object.fromEntries(new URLSearchParams(raw.toString())) : raw;
        const sent: Sent = { method: request.method!, path: request.url!, headers: request.headers, body };
        this.sent.push(sent);
        const reply = this.takeNext(sent) ?? this.answer(sent);
        const isFile = Buffer.isBuffer(reply.body);
        response.writeHead(reply.status, { "Content-Type": isFile ? "application/octet-stream" : "application/json", ...reply.headers });
        response.end(isFile ? reply.body : JSON.stringify(reply.body));
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** The bodies of all generation requests so far. */
  asked = (): any[] => this.sent.filter(({ method, path }) => method === "POST" && path === "/v1beta/interactions").map(({ body }) => body);

  /** Forgets earlier generations, as Google does after a while. */
  forget = (): void => this.interactions.clear();

  private takeNext(sent: Sent): Reply | undefined {
    for (const [i, answer] of this.next.entries()) {
      const reply = answer(sent);
      if (!reply) continue;
      this.next.splice(i, 1);
      return reply;
    }
    return undefined;
  }

  private answer(sent: Sent): Reply {
    const { method, path, headers, body } = sent;
    const route = `${method} ${path.split("?")[0]}`;
    if (route === "POST /token") return this.token(body);
    if (route === "POST /mcp") return this.colab(sent);
    if (path.startsWith("/machine/")) return this.machine(sent);

    if (route.startsWith("POST /upload-here/")) {
      const name = path.split("/").at(-1)!;
      const file = this.files.get(name)!;
      file.bytes = Buffer.concat([file.bytes, body]);
      const done = String(headers["x-goog-upload-command"]).includes("finalize");
      return { status: 200, body: done ? { file: { name: `files/${name}`, uri: `${this.origin}/v1beta/files/${name}`, mimeType: file.mime, state: "ACTIVE" } } : {} };
    }
    if (!String(headers["x-goog-api-key"] ?? "").startsWith("good")) {
      return error(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", "API_KEY_INVALID");
    }
    if (route === "GET /v1beta/models") {
      return { status: 200, body: { models: [{ name: "models/gemini-helium", displayName: "Gemini Helium" }, { name: "models/lyria-4", displayName: "Lyria 4" }] } };
    }
    if (route === "POST /upload/v1beta/files") {
      const name = `up${++this.count}`;
      this.files.set(name, { bytes: Buffer.alloc(0), mime: String(headers["x-goog-upload-header-content-type"]) });
      return { status: 200, body: {}, headers: { "x-goog-upload-url": `${this.origin}/upload-here/${name}` } };
    }
    const [, file, download] = /^GET \/v1beta\/files\/(\w+)(:download)?$/.exec(route) ?? [];
    if (file && !this.files.has(file)) return error(404, "NOT_FOUND", "File not found.");
    if (file && download) return this.processing > 0 ? error(400, "FAILED_PRECONDITION", "The file is not ready.") : { status: 200, body: this.files.get(file)!.bytes };
    if (file) return { status: 200, body: { name: `files/${file}`, state: this.processing-- > 0 ? "PROCESSING" : "ACTIVE" } };
    if (route === "POST /v1beta/interactions") return this.create(body);
    const id = /^GET \/v1beta\/interactions\/(\w+)$/.exec(route)?.[1];
    if (id) return this.look(id);
    return error(404, "NOT_FOUND", `No such address: ${route}`);
  }

  private create(body: any): Reply {
    if (body.background && !this.background) return refusal(400, "invalid_request", "Request contains an invalid argument.");
    if (body.previous_interaction_id && !this.interactions.has(body.previous_interaction_id)) {
      return refusal(404, "not_found", "The previous interaction was not found.");
    }
    const id = `int${++this.count}`;
    const failure = body.background ? this.failures.shift() : undefined;
    this.interactions.set(id, { failure, model: body.model, steps: failure ? [] : this.make(body), left: body.background ? this.polls : 0 });
    const ready = this.look(id);
    return body.background && this.polls > 0 ? { status: 200, body: { id, status: "in_progress" } } : ready;
  }

  private look(id: string): Reply {
    const job = this.interactions.get(id);
    if (!job) return refusal(404, "not_found", "Interaction not found.");
    if (job.left-- > 0) return { status: 200, body: { id, status: "in_progress" } };
    if (job.failure) return { status: 200, body: { id, status: "failed", model: job.model, errors: [job.failure] } };
    return { status: 200, body: { id, status: "completed", model: job.model, steps: job.steps } };
  }

  private make(body: any): Step[] {
    const input: Step = { type: "user_input", content: body.input };
    const output = (...content: Part[]): Step[] => [input, { type: "thought" }, { type: "model_output", content }];
    const model = String(body.model);
    if (model.includes("omni")) {
      const name = `vid${++this.count}`;
      this.files.set(name, { bytes: this.samples.video, mime: "video/mp4" });
      return output({ type: "video", uri: `${this.origin}/v1beta/files/${name}:download?alt=media`, mime_type: "video/mp4" });
    }
    if (model.includes("lyria")) {
      return output({ type: "text", text: "[Verse]\nRain on the window" }, { type: "audio", data: this.samples.audio.toString("base64"), mime_type: "audio/mpeg" });
    }
    if (model.includes("tts")) return output({ type: "audio", data: Buffer.alloc(4800, 1).toString("base64"), mime_type: "audio/l16; rate=24000", sample_rate: 24000, channels: 1 });
    if (model.includes("banana") || model.includes("image")) {
      return output({ type: "image", data: this.samples.image.toString("base64"), mime_type: "image/png" });
    }
    const searched = body.tools?.some((tool: { type: string }) => tool.type === "google_search");
    return output({
      type: "text",
      text: `You asked: ${body.input.at(-1).text}`,
      ...(searched && { annotations: [{ type: "url_citation", url: "https://example.com/news", title: "News" }] }),
    });
  }

  private token(body: Record<string, string>): Reply {
    if (body.client_secret !== "right-secret") return { status: 401, body: { error: "invalid_client", error_description: "The provided client secret is invalid." } };
    if (body.grant_type === "authorization_code") return { status: 200, body: { access_token: "google-access", refresh_token: "google-refresh", expires_in: 3599 } };
    if (body.refresh_token === "google-refresh") return { status: 200, body: { access_token: "google-access", expires_in: 3599 } };
    return { status: 400, body: { error: "invalid_grant", error_description: "Token has been expired or revoked." } };
  }

  private colab({ headers, body }: Sent): Reply {
    if (headers.authorization !== "Bearer google-access") return { status: 401, body: { error: { message: "UNAUTHENTICATED" } } };
    const { name, arguments: args } = body.params;
    const specs = [
      { key: { variant: "VARIANT_DEFAULT", accelerator: "NONE", shape: "SHAPE_STANDARD" }, eligible: true },
      { key: { variant: "VARIANT_GPU", accelerator: "T4", shape: "SHAPE_STANDARD" }, eligible: true },
      { key: { variant: "VARIANT_GPU", accelerator: "A100", shape: "SHAPE_HIGHMEM" }, eligible: false },
    ];
    const tools: Record<string, () => unknown> = {
      get_subscription: () => ({ tier: "SUBSCRIPTION_TIER_PRO" }),
      list_runtimes: () => ({ runtimes: this.machines }),
      list_runtime_specs: () => ({ runtimeSpecs: specs }),
      get_runtime: () => this.machines.find((machine) => machine.name === args.name),
      create_runtime: () => {
        const machine = { name: `runtimes/m${++this.count}`, runtimeSpec: args.runtime.runtimeSpec, connectionInfo: { url: `${this.origin}/machine`, token: "proxy" } };
        this.machines.push(machine);
        return machine;
      },
      delete_runtime: () => {
        this.machines = this.machines.filter((machine) => machine.name !== args.name);
        return {};
      },
      execute_code: () => {
        if (args.code.includes("_studio_files")) {
          const list = [...this.machineFiles].filter(([path]) => path !== "input").map(([path, bytes]) => ({ path: `/${path}`, size: bytes.length }));
          return { stdout: `${JSON.stringify(list)}\n` };
        }
        return this.python(args.code);
      },
    };
    const value = tools[name]!();
    const message = { jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value } };
    return { status: 200, body: Buffer.from(`event: message\ndata: ${JSON.stringify(message)}\n\n`), headers: { "Content-Type": "text/event-stream" } };
  }

  private machine({ method, path, headers, body }: Sent): Reply {
    if (headers["x-colab-runtime-proxy-token"] !== "proxy") return { status: 403, body: {} };
    const file = decodeURIComponent(path.replace(/^\/machine\/(api\/contents|files)\//, ""));
    if (method === "PUT") {
      this.machineFiles.set(file, Buffer.from(body.content, "base64"));
      return { status: 201, body: {} };
    }
    const bytes = this.machineFiles.get(file);
    return bytes ? { status: 200, body: bytes } : { status: 404, body: {} };
  }
}

/** A problem as the Interactions API reports it. */
export const refusal = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message } } });

/** A problem as Google's gateway and its older endpoints report it. */
export function error(code: number, status: string, message: string, reason?: string): Reply {
  return { status: code, body: { error: { code, status, message, ...(reason && { details: [{ reason }] }) } } };
}
