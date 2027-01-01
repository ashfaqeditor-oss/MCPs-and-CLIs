import type { Config } from "@netlify/functions";
import { handleColabPages } from "../../src/colab/pages.ts";
import { handleOAuth } from "../../src/oauth.ts";

/** Signing in: the page for the Gemini key, the OAuth endpoints, and linking Google Colab. */
export default (request: Request): Promise<Response> =>
  new URL(request.url).pathname.startsWith("/colab/") ? handleColabPages(request) : handleOAuth(request);

export const config: Config = {
  path: [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/*",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/*",
    "/oauth/*",
    "/colab/*",
  ],
  rateLimit: { windowSize: 60, windowLimit: 60, aggregateBy: ["ip", "domain"] },
};
