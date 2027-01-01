import type { Config } from "@netlify/functions";
import { handleSignIn } from "../../src/sign-in/routes.ts";

/** Signing in: the setup page, the connect page, the way back from Google, and the OAuth endpoints for chat apps. */
export default handleSignIn;

export const config: Config = {
  path: [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/*",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-authorization-server/*",
    "/oauth/*",
    "/google/callback",
    "/setup",
  ],
  rateLimit: { windowSize: 60, windowLimit: 60, aggregateBy: ["ip", "domain"] },
};
