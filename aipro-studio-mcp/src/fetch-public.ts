import { lookup as resolve } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as plainFetch, type Response } from "undici";
import { UserError } from "./errors.ts";
import { readLimited } from "./media.ts";

/**
 * Addresses that belong to this machine or a private network. A link must never lead there.
 * The two kinds are kept apart because Node matches IPv4 addresses against IPv6 rules as well.
 */
const PRIVATE_4 = new BlockList();
for (const [address, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  PRIVATE_4.addSubnet(address, bits, "ipv4");
}
const PRIVATE_6 = new BlockList();
for (const [address, bits] of [
  ["::", 96],
  ["::ffff:0:0", 96],
  ["64:ff9b::", 32],
  ["100::", 64],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  PRIVATE_6.addSubnet(address, bits, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !PRIVATE_4.check(address, "ipv4");
  return family === 6 && !PRIVATE_6.check(address, "ipv6");
}

/** Checks the address at the moment of connecting, so a name can't be switched to a private one in between. */
const publicOnly: LookupFunction = (hostname, options, callback) => {
  resolve(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
      return callback(Object.assign(new Error("That address is not public"), { code: "ENOTPUBLIC" }), "", 0);
    }
    if (options.all) return (callback as unknown as (error: null, all: typeof addresses) => void)(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};
const publicWeb = new Agent({ connect: { lookup: publicOnly, timeout: 10_000 } });

export function checkLink(link: string): URL {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw new UserError(`"${link.slice(0, 100)}" is not a link or an ID from the library.`);
  }
  if (url.protocol !== "https:" || isIP(url.hostname.replace(/^\[|\]$/g, "")) || !url.hostname.includes(".")) {
    throw new UserError(`${url.hostname || "That address"} can't be used.`, "Use a public https:// link.");
  }
  return url;
}

/** Downloads a file from a public link. */
export async function fetchPublic(link: string, limit: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; mime: string; name: string }> {
  let url = checkLink(link);
  let response: Response;
  try {
    for (let hop = 0; ; hop++) {
      response = await plainFetch(url, {
        dispatcher: publicWeb,
        redirect: "manual",
        signal: AbortSignal.timeout(40_000),
        headers: { "User-Agent": "aipro-studio-mcp", Accept: "image/*,video/*,audio/*,application/pdf,*/*;q=0.5" },
      });
      const next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!next) break;
      await response.body?.cancel();
      if (hop === 5) throw new UserError(`${url.hostname} redirects too many times.`);
      url = checkLink(new URL(next, url).href);
    }
    if (!response.ok || !response.body) throw new UserError(`${url.hostname} didn't return the file (HTTP ${response.status}).`, "Check that the link opens without signing in.");
    const bytes = await readLimited(response.body as unknown as ReadableStream<Uint8Array>, limit);
    return { bytes, mime: response.headers.get("content-type") ?? "", name: decodeName(url) };
  } catch (error) {
    if (error instanceof UserError) throw error;
    throw new UserError(`The file at ${url.hostname} couldn't be downloaded.`, "Check the link, or upload the file with upload_media.");
  }
}

function decodeName(url: URL): string {
  const last = url.pathname.split("/").at(-1) ?? "";
  try {
    return decodeURIComponent(last) || url.hostname;
  } catch {
    return last || url.hostname;
  }
}
