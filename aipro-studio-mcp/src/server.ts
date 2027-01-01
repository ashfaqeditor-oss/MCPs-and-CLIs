import { createMcpHandler, getOAuthProtectedResourceMetadataUrl, McpServer, requireBearerAuth } from "@modelcontextprotocol/server";
import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { viewerHtml } from "./generated/viewer.ts";
import { CORS, preflight } from "./http.ts";
import { MCP_PATH, verifyAccessToken } from "./oauth.ts";
import type { Session } from "./session.ts";
import { addAccountTool } from "./tools/account.ts";
import { VIEWER_URI } from "./tools/common.ts";
import { addLibraryTools } from "./tools/library.ts";
import { addMediaTools } from "./tools/media.ts";

const INSTRUCTIONS = `AI Pro Studio makes and edits videos and images with Google's models, the same families as in Google Flow. Everything happens here in the chat; the person never has to open Flow.

- Google charges what you make to the person's own Google Cloud project. The prices in the tool descriptions are from January 2027. Make one of each thing unless they ask for more, and never repeat a call because it is slow.
- Results appear in a player in the chat and are kept in a library. Refer to them by ID (img_…, vid_…) to edit, extend or reuse them, for example an image as the first frame of a video.
- Video takes minutes. The tool returns at once and the player fills in by itself. Use get_generation when you need the finished file yourself.
- Files attached to the chat can't be read from here. Use upload_media, or a public link.
- If a tool says billing is needed, explain that the person's Google project needs it turned on in Google AI Studio. Google AI Pro includes $10 a month for this, which people claim there with “Claim monthly credits”. The credits inside the Flow app are separate and can't be used here.`;

export async function handleMcp(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") return preflight();
  const { origin } = new URL(request.url);
  // Someone opened the address in a browser: show them what to do with it.
  if (request.method === "GET" && request.headers.get("accept")?.includes("text/html")) return Response.redirect(origin, 302);
  const gate = requireBearerAuth({
    verifier: { verifyAccessToken },
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(new URL(MCP_PATH, origin)),
  });
  const auth = await gate(request);
  if (auth instanceof Response) return withCors(auth);

  const session = auth.extra!.session as Session;
  const handler = createMcpHandler(() => createServer(session, origin), {
    onerror: (error) => console.error("MCP error:", error),
  });
  return withCors(await handler.fetch(request, { authInfo: auth }));
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function createServer(session: Session, origin: string): McpServer {
  const server = new McpServer(
    {
      name: "aipro-studio",
      title: "AI Pro Studio",
      version: "2.0.0",
      websiteUrl: origin,
      icons: [{ src: `${origin}/icon.png`, mimeType: "image/png", sizes: ["256x256"] }],
    },
    { instructions: INSTRUCTIONS },
  );
  const toolbox = { server, caller: { uid: session.uid, refreshToken: session.refreshToken, origin } };
  addMediaTools(toolbox);
  addLibraryTools(toolbox);
  addAccountTool(toolbox, session);
  addViewer(server, origin);
  return server;
}

/** The player that chat apps show under a result. */
function addViewer(server: McpServer, origin: string): void {
  registerAppResource(server, "Player", VIEWER_URI, { description: "Shows videos, images and uploads from AI Pro Studio." }, () => ({
    contents: [
      {
        uri: VIEWER_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: viewerHtml,
        // The player may load files from this site and nowhere else.
        _meta: { ui: { csp: { connectDomains: [origin], resourceDomains: [origin] }, prefersBorder: true } },
      },
    ],
  }));
}
