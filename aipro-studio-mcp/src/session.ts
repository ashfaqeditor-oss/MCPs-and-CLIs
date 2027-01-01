import { fingerprint, hex, inSeconds, randomBytes, seal, sha256, toBase64Url, unseal, utf8 } from "./crypto.ts";
import { randomChars } from "./ids.ts";
import { loginStore } from "./stores.ts";

/** Who is calling. It lives, encrypted, inside the access token and is never written to storage. */
export interface Session {
  /** Owns the library. Made from the Google account, so the same account sees the same library in every app. */
  uid: string;
  /** The address of the Google account, to show which one is connected. */
  email: string;
  /** Gets access to Google for this person. Google ends it when they remove the app from their account. */
  refreshToken: string;
  /** This connection. */
  gid: string;
  /** The app that connected, such as "Claude", and its OAuth client ID. */
  client: string;
  clientId: string;
}

interface Grant {
  uid: string;
  client: string;
  createdAt: number;
  /** Number of the newest refresh token. */
  step: number;
  rotatedAt: number;
  revoked?: boolean;
}

interface CodeRecord {
  redirectUri: string;
  challenge: string;
  session: Omit<Session, "gid">;
  exp: number;
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
}

const ACCESS_SECONDS = 60 * 60;
const REFRESH_SECONDS = 180 * 24 * 60 * 60;
const CODE_SECONDS = 2 * 60;
/** A client that lost the reply to a refresh can repeat it with the previous token for this long. */
const REPEAT_MS = 24 * 60 * 60 * 1000;

const ACCESS_PREFIX = "aps_a_";
const REFRESH_PREFIX = "aps_r_";

export async function userIdFor(googleAccount: string): Promise<string> {
  return `u_${hex(await fingerprint("user", googleAccount)).slice(0, 32)}`;
}

// ---------------------------------------------------------------- one-time codes

/** Saves a sign-in under a one-time code. The record can only be opened with the code itself. */
export async function createCode(record: Omit<CodeRecord, "exp">): Promise<string> {
  const code = toBase64Url(randomBytes(32));
  const exp = inSeconds(CODE_SECONDS);
  const sealed = await seal("code", { ...record, exp }, utf8(code));
  await loginStore().set(await codeKey(code), sealed, { onlyIfNew: true, metadata: { exp } });
  return code;
}

/** Opens a code and burns it. Returns null if it is unknown, expired or already used. */
export async function redeemCode(code: string): Promise<CodeRecord | null> {
  const store = loginStore();
  const key = await codeKey(code);
  const entry = await store.getWithMetadata(key);
  if (!entry?.data || entry.data === "used") return null;
  const { modified } = await store.set(key, "used", { onlyIfMatch: entry.etag, metadata: entry.metadata });
  if (!modified) return null;
  return unseal<CodeRecord>("code", entry.data, utf8(code));
}

/** Blobs never expire on their own, so old codes are cleared whenever someone signs in. */
export async function clearOldCodes(): Promise<void> {
  const store = loginStore();
  const { blobs } = await store.list({ prefix: "code/" });
  await Promise.all(
    blobs.map(async ({ key }) => {
      const entry = await store.getMetadata(key);
      if (entry && Number(entry.metadata.exp) * 1000 < Date.now()) await store.delete(key);
    }),
  );
}

const codeKey = async (code: string): Promise<string> => `code/${hex(await sha256(code))}`;

// ---------------------------------------------------------------- tokens

export async function startConnection(session: Omit<Session, "gid">): Promise<Tokens> {
  const gid = `c_${randomChars(20)}`;
  const now = Date.now();
  const grant: Grant = { uid: session.uid, client: session.client, createdAt: now, step: 1, rotatedAt: now };
  await loginStore().setJSON(`grant/${gid}`, grant);
  return issue({ ...session, gid }, 1);
}

/** Swaps a refresh token for new tokens. Returns null when the person has to connect again. */
export async function refreshConnection(token: string, fromClient?: string): Promise<Tokens | null> {
  const opened = await openToken<Session & { step: number }>(REFRESH_PREFIX, "refresh", token);
  if (!opened || (fromClient && fromClient !== opened.clientId)) return null;
  const { step, uid, email, refreshToken, gid, client, clientId } = opened;
  const session: Session = { uid, email, refreshToken, gid, client, clientId };
  const store = loginStore();

  for (let attempt = 0; attempt < 3; attempt++) {
    const entry = await store.getWithMetadata(`grant/${gid}`, { type: "json" });
    const grant = entry?.data as Grant | undefined;
    if (!grant || grant.revoked) return null;

    if (step === grant.step) {
      const next: Grant = { ...grant, step: step + 1, rotatedAt: Date.now() };
      const { modified } = await store.setJSON(`grant/${gid}`, next, { onlyIfMatch: entry!.etag });
      if (modified) return issue(session, next.step);
      continue; // Two refreshes arrived together. Look again: this one is now a repeat.
    }
    if (step === grant.step - 1 && Date.now() - grant.rotatedAt < REPEAT_MS) return issue(session, grant.step);
    return null;
  }
  return null;
}

export async function revokeConnection(token: string): Promise<void> {
  const opened =
    (await openToken<Session>(REFRESH_PREFIX, "refresh", token)) ?? (await openToken<Session>(ACCESS_PREFIX, "access", token));
  if (!opened) return;
  const store = loginStore();
  const grant = (await store.get(`grant/${opened.gid}`, { type: "json" })) as Grant | null;
  if (grant) await store.setJSON(`grant/${opened.gid}`, { ...grant, revoked: true });
}

export async function readAccessToken(token: string): Promise<(Session & { exp: number }) | null> {
  return openToken<Session & { exp: number }>(ACCESS_PREFIX, "access", token);
}

async function issue(session: Session, step: number): Promise<Tokens> {
  return {
    access_token: ACCESS_PREFIX + (await seal("access", { ...session, exp: inSeconds(ACCESS_SECONDS) })),
    refresh_token: REFRESH_PREFIX + (await seal("refresh", { ...session, step, exp: inSeconds(REFRESH_SECONDS) })),
    token_type: "Bearer",
    expires_in: ACCESS_SECONDS,
  };
}

async function openToken<T extends object>(prefix: string, purpose: string, token: string): Promise<T | null> {
  if (!token.startsWith(prefix)) return null;
  return unseal<T>(purpose, token.slice(prefix.length));
}
