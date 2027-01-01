import { hex, same, seal, sha256, unseal } from "../crypto.ts";
import { type GoogleClient, readApp, saveApp } from "../google/account.ts";
import { escapeHtml, readForm, setting } from "../http.ts";
import { MCP_PATH } from "../oauth.ts";
import { BUSY_BUTTON, COPY_BUTTONS, copyBox, page, problemBox, problemPage } from "../pages.ts";
import { REMEMBER_MINUTES, rememberVisitor } from "./connect.ts";
import { callbackUrl, GOOGLE_SIGN_IN, GOOGLE_WARNING, isProblem, leaveForGoogle, type Problem, turnOnApi, type Visitor } from "./trip.ts";

// The page where the site's owner registers their Google client, once. Whoever signs in at the end of
// it becomes the only person who can connect, because Google charges everything to the owner's project.

const CONSOLE = "https://console.cloud.google.com";

/** Explains why the setup page is closed. Returns null when this code opens it. */
async function closed(code: string): Promise<Response | null> {
  const expected = setting("SETUP_CODE");
  const app = await readApp();
  if (app && (!expected || app.usedCode === (await mark(expected)))) {
    return problemPage(
      "This site is already set up.",
      "Connect it in your chat app and choose Continue with Google. To set it up again, save a new SETUP_CODE in Netlify and deploy the site again.",
      410,
    );
  }
  if (!expected) return problemPage("This site can't be set up yet.", "Its owner has to save a SETUP_CODE in Netlify and deploy the site again.", 503);
  return same(code, expected) ? null : problemPage("This setup link isn't right.", "Copy the whole link and open it again.", 403);
}

const mark = async (code: string): Promise<string> => hex(await sha256(`setup:${code}`));

export async function showSetup(url: URL): Promise<Response> {
  const code = url.searchParams.get("code") ?? "";
  return (await closed(code)) ?? setupPage(url, code);
}

interface Again {
  problem: Problem;
  client: Partial<GoogleClient>;
  wide?: boolean;
}

async function setupPage(url: URL, code: string, again?: Again): Promise<Response> {
  const { problem, client, wide } = again ?? {};
  const outside = (path: string, text: string) => `<a href="${path.startsWith("https:") ? path : CONSOLE + path}" target="_blank" rel="noreferrer">${text}</a>`;
  const steps = `
    <ol class="steps">
      <li><b>Get your credits.</b> In ${outside("https://aistudio.google.com/", "Google AI Studio")}, choose <b>Claim monthly credits</b>. Pick a project and set up billing. The first time, Google usually asks for a $5 deposit.</li>
      <li><b>Turn on the API.</b> Open ${outside("/flows/enableapi?apiid=generativelanguage.googleapis.com", "this page")}, pick that project, then choose <b>Next</b> and <b>Enable</b>.</li>
      <li><b>Make the sign-in screen.</b> Open ${outside("/auth/overview", "this page")} and choose <b>Get started</b>. Type any app name and your email, choose <b>External</b>, agree to the policy, then choose <b>Create</b>.</li>
      <li><b>Publish it.</b> Open ${outside("/auth/audience", "this page")} and choose <b>Publish app</b>, then <b>Confirm</b>. Without this, Google signs you out every week.</li>
      <li><b>Make the client.</b> Open ${outside("/auth/clients", "this page")}, choose <b>Create client</b>, then the type <b>Web application</b>. Under <b>Authorized redirect URIs</b>, choose <b>Add URI</b> and paste this:
        ${copyBox(callbackUrl(url.origin))}
        Then choose <b>Create</b>. Google shows a client ID and a client secret.</li>
      <li><b>Paste both here</b> and continue.</li>
    </ol>`;
  return page({
    title: "Set up your Google sign-in",
    status: problem ? 400 : 200,
    roomy: true,
    formTargets: [GOOGLE_SIGN_IN],
    script: COPY_BUTTONS + BUSY_BUTTON,
    body: `
      <h1>Set up your Google sign-in</h1>
      <p>You do this once. It takes about five minutes. Use the same Google account and the same project in every step.</p>
      ${problemBox(problem?.message, problem?.about === "api" ? turnOnApi(client?.clientId ?? "") : undefined)}
      ${problem ? `<details><summary>Show the steps again</summary>${steps}</details>` : steps}
      <form method="post" action="/setup">
        <input type="hidden" name="code" value="${escapeHtml(code)}">
        ${wide ? `<input type="hidden" name="wide" value="1">` : ""}
        <label for="id">Client ID</label>
        <input type="text" id="id" name="client_id" required autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="….apps.googleusercontent.com" value="${escapeHtml(client?.clientId ?? "")}">
        <label for="secret">Client secret</label>
        ${
          client?.clientSecret
            ? `<input type="hidden" name="kept" value="${await seal("kept-secret", { clientSecret: client.clientSecret })}">
        <input type="password" id="secret" name="client_secret" autocomplete="off" placeholder="Kept. Paste only to change it.">`
            : `<input type="password" id="secret" name="client_secret" required autocomplete="off">`
        }
        <button type="submit">Continue with Google</button>
      </form>
      <p class="note">${GOOGLE_WARNING}</p>
      <p class="note">The client ID and secret are stored encrypted on this site. Only the Google account you sign in with now can connect later.</p>`,
  });
}

export async function startSetup(request: Request, url: URL): Promise<Response> {
  const form = await readForm(request);
  const field = (name: string) => form.get(name)?.trim() ?? "";
  const code = field("code");
  const stop = await closed(code);
  if (stop) return stop;

  const kept = await unseal<{ clientSecret: string }>("kept-secret", field("kept"));
  const client = { clientId: field("client_id"), clientSecret: field("client_secret") || (kept?.clientSecret ?? "") };
  const again = (message: string) => setupPage(url, code, { problem: { message }, client });
  if (!/^\d+-[\w-]+\.apps\.googleusercontent\.com$/.test(client.clientId)) return again("That isn't a client ID. It ends in .apps.googleusercontent.com. Copy it again from Google.");
  if (!/^[\x21-\x7e]{10,200}$/.test(client.clientSecret)) return again("That isn't a client secret. Copy it again from Google.");
  return leaveForGoogle(url, client.clientId, { for: "setup", code, ...client }, form.has("wide"));
}

export async function finishSetup(url: URL, { code, ...client }: GoogleClient & { code: string }, wide: boolean, result: Visitor | Problem): Promise<Response> {
  const stop = await closed(code);
  if (stop) return stop;
  if (isProblem(result)) {
    const { clientId, clientSecret } = client;
    return setupPage(url, code, {
      problem: result,
      client: { clientId, ...(result.about !== "secret" && { clientSecret }) },
      wide: wide || result.about === "permission",
    });
  }

  await saveApp({ clientId: client.clientId, clientSecret: client.clientSecret, owner: result.sub, wide, usedCode: await mark(code) });
  return page({
    title: "You're set up",
    script: COPY_BUTTONS,
    headers: { "Set-Cookie": await rememberVisitor(result) },
    body: `
      <h1>You're set up</h1>
      <p>Signed in as ${escapeHtml(result.email)}. Now add this site to Claude:</p>
      <ol class="steps">
        <li>Open <a href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">Connectors in Claude</a>. Choose <b>Add</b>, then <b>Add custom connector</b>.</li>
        <li>Paste this link, then choose <b>Continue</b> and <b>Add</b>:
          ${copyBox(url.origin + MCP_PATH)}</li>
        <li>Choose <b>Connect</b>, then the button with your address on it.</li>
      </ol>
      <p class="note">If you wait more than ${REMEMBER_MINUTES} minutes, or use another browser, you sign in with Google once more.</p>`,
  });
}
