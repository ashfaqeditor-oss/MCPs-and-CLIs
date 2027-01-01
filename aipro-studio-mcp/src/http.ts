// For the endpoints that chat apps call. None of them use cookies, so letting any origin read them gives nothing away.
export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Mcp-Method, Mcp-Name, Last-Event-ID",
  "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store", ...CORS, ...headers } });
}

export const preflight = (): Response => new Response(null, { status: 204, headers: CORS });

export const readForm = async (request: Request): Promise<URLSearchParams> => new URLSearchParams(await request.text());

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A setting from the Netlify dashboard. Undefined outside Netlify and when it is not set. */
export function setting(name: string): string | undefined {
  const runtime = (globalThis as { Netlify?: { env: { get(name: string): string | undefined } } }).Netlify;
  return (runtime?.env.get(name) ?? process.env[name])?.trim() || undefined;
}
