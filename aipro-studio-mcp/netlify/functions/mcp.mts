import type { Config } from "@netlify/functions";
import { handleMcp } from "../../src/server.ts";

/** The address people add to their chat app. */
export default handleMcp;

export const config: Config = {
  path: "/mcp",
  rateLimit: { windowSize: 60, windowLimit: 300, aggregateBy: ["ip", "domain"] },
};
