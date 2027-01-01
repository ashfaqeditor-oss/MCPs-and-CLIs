import { fingerprint, toBase64Url } from "./crypto.ts";
import { setting } from "./http.ts";
import { randomChars } from "./ids.ts";
import { loginStore } from "./stores.ts";

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: string[];
  /** How the app proves itself at the token endpoint. Most are public and rely on PKCE. */
  auth: "none" | "client_secret_post" | "client_secret_basic";
}

/**
 * The connect page gives an app the use of someone's Google sign-in, so the result may only be sent to
 * apps people really use. Without this list, anyone could register an address of their own and send the
 * owner a link to the page.
 */
const TRUSTED_HOSTS = [
  "claude.ai",
  "claude.com",
  "chatgpt.com",
  "chat.openai.com",
  "platform.openai.com",
  "cursor.com",
  "www.cursor.com",
  "vscode.dev",
  "insiders.vscode.dev",
];
const TRUSTED_SCHEMES = ["claude:", "cursor:", "vscode:", "vscode-insiders:", "windsurf:"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

const isLoopback = (url: URL): boolean => url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);

export function isTrustedRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (isLoopback(url) || TRUSTED_SCHEMES.includes(url.protocol)) return true;
  const extra = (setting("EXTRA_REDIRECT_HOSTS") ?? "").split(",").map((host) => host.trim().toLowerCase());
  return url.protocol === "https:" && url.port === "" && [...TRUSTED_HOSTS, ...extra].includes(url.hostname);
}

/** Exact match, except that apps on the person's own computer may use any port. */
export function redirectMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  const url = new URL(requested);
  if (!isLoopback(url)) return false;
  return registered.some((uri) => {
    const other = new URL(uri);
    return isLoopback(other) && other.hostname === url.hostname && other.pathname === url.pathname && other.search === url.search;
  });
}

export async function saveClient(client: Omit<OAuthClient, "id">): Promise<OAuthClient> {
  const saved = { ...client, id: `app_${randomChars(20)}` };
  await loginStore().setJSON(`client/${saved.id}`, saved);
  return saved;
}

export async function findClient(id: string): Promise<OAuthClient | null> {
  // Claude can also name itself with a fixed address instead of registering. Its return addresses
  // are public and never change, so there is no need to fetch that document.
  if (/^https:\/\/claude\.ai\/oauth\/[\w./-]+$/.test(id)) {
    return {
      id,
      name: id.includes("claude-code") ? "Claude Code" : "Claude",
      redirectUris: [
        "https://claude.ai/api/mcp/auth_callback",
        "https://claude.com/api/mcp/auth_callback",
        "http://localhost/callback",
        "http://127.0.0.1/callback",
      ],
      auth: "none",
    };
  }
  if (!/^app_[0-9a-z]{20}$/.test(id)) return null;
  return (await loginStore().get(`client/${id}`, { type: "json" })) as OAuthClient | null;
}

/** Derived rather than stored, so there is no list of secrets to leak. */
export async function clientSecret(id: string): Promise<string> {
  return toBase64Url(await fingerprint("client-secret", id));
}
