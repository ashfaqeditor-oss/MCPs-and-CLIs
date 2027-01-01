import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

// A stand-in for Google: its sign-in and its Gemini API. It keeps what it was sent, so tests can check
// the exact requests, and answers the way the real one does.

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

export interface Account {
  sub: string;
  email: string;
}
export const OWNER: Account = { sub: "1001", email: "owner@example.com" };
export const STRANGER: Account = { sub: "2002", email: "stranger@example.com" };
export const CLIENT = { clientId: "123456789012-abc123.apps.googleusercontent.com", clientSecret: "GOCSPX-right-secret" };

const CLOUD = "https://www.googleapis.com/auth/cloud-platform";

/** The smallest files that pass for real ones. */
export const SAMPLES = {
  png: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQjw0AAAGbAN3PdOR3AAAAAElFTkSuQmCC", "base64"),
  mp4: Buffer.concat([Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"), Buffer.alloc(200, 7)]),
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
  samples: { image: Buffer; video: Buffer } = { image: SAMPLES.png, video: SAMPLES.mp4 };
  /** True when the project hasn't turned on the Gemini API. */
  apiOff = false;
  /** True when Google won't work without the permission for all of Google Cloud. */
  strict = false;

  private codes = new Map<string, { account: Account; scope: string; challenge: string; redirectUri: string }>();
  private signIns = new Map<string, { account: Account; scope: string }>();
  /** Access tokens that still work, and what they allow. */
  private access = new Map<string, string>();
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

  /** What a person does on Google's pages. Returns the address Google sends them to. */
  visit(address: string, account = OWNER, { cancel = false, untick = "" } = {}): string {
    const ask = new URL(address).searchParams;
    const back = new URL(ask.get("redirect_uri")!);
    back.searchParams.set("state", ask.get("state")!);
    const scope = ask.get("scope")!.split(" ").filter((one) => one !== untick).join(" ");
    const code = `code-${++this.count}`;
    if (cancel) back.searchParams.set("error", "access_denied");
    else back.searchParams.set("code", code);
    this.codes.set(code, { account, scope, challenge: ask.get("code_challenge")!, redirectUri: back.origin + back.pathname });
    return back.href;
  }

  /** Signs someone in without the pages. */
  signIn(account = OWNER, scope = "openid email"): { refreshToken: string; accessToken: string } {
    const refreshToken = `google-refresh-${++this.count}`;
    this.signIns.set(refreshToken, { account, scope });
    return { refreshToken, accessToken: this.letIn(scope) };
  }

  private letIn(scope: string): string {
    const token = `google-access-${++this.count}`;
    this.access.set(token, scope);
    return token;
  }

  /** Ends all access tokens, as Google does after an hour. */
  expire = (): void => this.access.clear();

  /** Ends all sign-ins, as when people remove the app from their Google account. */
  signOutAll(): void {
    this.access.clear();
    this.signIns.clear();
  }

  /** The bodies of all generation requests so far. */
  asked = (): any[] =>
    this.sent.filter(({ method, path, body }) => method === "POST" && path === "/v1beta/interactions" && body.model !== "sign-in-check").map(({ body }) => body);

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
    if (route.startsWith("POST /upload-here/")) {
      const name = path.split("/").at(-1)!;
      const file = this.files.get(name)!;
      file.bytes = Buffer.concat([file.bytes, body]);
      const done = String(headers["x-goog-upload-command"]).includes("finalize");
      return { status: 200, body: done ? { file: { name: `files/${name}`, uri: `${this.origin}/v1beta/files/${name}`, mimeType: file.mime, state: "ACTIVE" } } : {} };
    }
    const scope = this.access.get(String(headers.authorization).replace("Bearer ", ""));
    if (scope === undefined) return error(401, "UNAUTHENTICATED", "Request had invalid authentication credentials.", "ACCESS_TOKEN_EXPIRED");
    if (this.apiOff) return error(403, "PERMISSION_DENIED", "Gemini API has not been used in project 123456789012 before or it is disabled.", "SERVICE_DISABLED");
    if (this.strict && !scope.includes(CLOUD)) return error(403, "PERMISSION_DENIED", "Request had insufficient authentication scopes.", "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    if (route === "GET /v1beta/files") return { status: 200, body: {} };
    if (route === "POST /upload/v1beta/files") {
      const name = `up${++this.count}`;
      this.files.set(name, { bytes: Buffer.alloc(0), mime: String(headers["x-goog-upload-header-content-type"]) });
      return { status: 200, body: {}, headers: { "x-goog-upload-url": `${this.origin}/upload-here/${name}` } };
    }
    const [, file, download] = /^GET \/v1beta\/files\/([\w-]+)(:download)?$/.exec(route) ?? [];
    if (file && !this.files.has(file)) return error(403, "PERMISSION_DENIED", `You do not have permission to access the File ${file} or it may not exist.`);
    if (file && download) return this.processing > 0 ? error(400, "FAILED_PRECONDITION", "The file is not ready.") : { status: 200, body: this.files.get(file)!.bytes };
    if (file) return { status: 200, body: { name: `files/${file}`, state: this.processing-- > 0 ? "PROCESSING" : "ACTIVE" } };
    if (route === "POST /v1beta/interactions") return this.create(body);
    const id = /^GET \/v1beta\/interactions\/([\w-]+)$/.exec(route)?.[1];
    if (id) return this.look(id);
    return error(404, "NOT_FOUND", `No such address: ${route}`);
  }

  private create(body: any): Reply {
    if (!/omni|banana/.test(body.model)) return refusal(404, "not_found", `The model ${body.model} was not found.`);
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
    if (!body.model.includes("omni")) return output({ type: "image", data: this.samples.image.toString("base64"), mime_type: "image/png" });
    const name = `vid${++this.count}`;
    this.files.set(name, { bytes: this.samples.video, mime: "video/mp4" });
    return output({ type: "video", uri: `${this.origin}/v1beta/files/${name}:download?alt=media`, mime_type: "video/mp4" });
  }

  private token(body: Record<string, string>): Reply {
    const refuse = (problem: string, description: string, status = 400): Reply => ({ status, body: { error: problem, error_description: description } });
    if (body.client_id !== CLIENT.clientId || body.client_secret !== CLIENT.clientSecret) return refuse("invalid_client", "The provided client secret is invalid.", 401);

    if (body.grant_type === "authorization_code") {
      const visit = this.codes.get(body.code!);
      this.codes.delete(body.code!);
      const proof = createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
      if (!visit || visit.challenge !== proof) return refuse("invalid_grant", "Malformed auth code.");
      if (visit.redirectUri !== body.redirect_uri) return refuse("redirect_uri_mismatch", "Bad Request");
      const { accessToken, refreshToken } = this.signIn(visit.account, visit.scope);
      const claims = Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: body.client_id, ...visit.account })).toString("base64url");
      return { status: 200, body: { access_token: accessToken, refresh_token: refreshToken, id_token: `e30.${claims}.x`, scope: visit.scope, expires_in: 3599 } };
    }
    const signIn = this.signIns.get(body.refresh_token!);
    if (!signIn) return refuse("invalid_grant", "Token has been expired or revoked.");
    return { status: 200, body: { access_token: this.letIn(signIn.scope), scope: signIn.scope, expires_in: 3599 } };
  }
}

/** A problem as the Interactions API reports it. */
export const refusal = (status: number, code: string, message: string): Reply => ({ status, body: { error: { code, message } } });

/** A problem as Google's gateway and its older endpoints report it. */
export function error(code: number, status: string, message: string, reason?: string): Reply {
  return { status: code, body: { error: { code, status, message, ...(reason && { details: [{ reason }] }) } } };
}
