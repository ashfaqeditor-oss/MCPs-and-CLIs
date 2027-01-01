import { EnvHttpProxyAgent } from "undici";

/** Tests replace all of Google with one local stand-in. */
const standIn = (): string | undefined => process.env.STUDIO_TEST_GOOGLE;

export const geminiHost = (): string => standIn() ?? "https://generativelanguage.googleapis.com";
export const colabHost = (): string => standIn() ?? "https://colaboratory.googleapis.com";
export const tokenHost = (): string => standIn() ?? "https://oauth2.googleapis.com";

/** Node gives up on a reply after five minutes by default. Songs, 4K video and notebooks can take longer. */
export const patient = new EnvHttpProxyAgent({ headersTimeout: 0, bodyTimeout: 0 });
