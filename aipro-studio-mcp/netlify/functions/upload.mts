import type { Config } from "@netlify/functions";
import { handleUpload } from "../../src/upload.ts";

/** Receives people's own files. */
export default handleUpload;

export const config: Config = {
  path: "/upload/*",
  rateLimit: { windowSize: 60, windowLimit: 300, aggregateBy: ["ip", "domain"] },
};
