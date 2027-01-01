import { randomBytes, toBase64Url } from "./crypto.ts";
import { escapeHtml } from "./http.ts";

interface Page {
  title: string;
  /** Trusted HTML. Anything from outside must go through escapeHtml first. */
  body: string;
  script?: string;
  status?: number;
  /** Where the form on this page may lead, including after redirects. */
  formTargets?: string[];
  connect?: string[];
  headers?: Record<string, string>;
  /** For a page with longer text. */
  roomy?: boolean;
}

export interface PageLink {
  href: string;
  text: string;
}

/** A small, self-contained page. It loads nothing from other sites and can't be framed. */
export function page({ title, body, script, status = 200, formTargets = [], connect = ["'none'"], headers = {}, roomy }: Page): Response {
  const nonce = toBase64Url(randomBytes(16));
  const policy = [
    "default-src 'none'",
    `style-src 'nonce-${nonce}'`,
    script ? `script-src 'nonce-${nonce}'` : "script-src 'none'",
    `connect-src ${connect.join(" ")}`,
    "img-src 'self' data:",
    `form-action ${["'self'", ...formTargets].join(" ")}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · AI Pro Studio</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main${roomy ? ' class="roomy"' : ""}>
<p class="brand">AI Pro Studio</p>
${body}
</main>
<footer>AI Pro Studio is an independent project. It isn't made or endorsed by Google.</footer>
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": policy.join("; "),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      ...headers,
    },
  });
}

export const problemPage = (message: string, help: string, status = 400): Response =>
  page({ title: "Something's not right", status, body: `<h1>${escapeHtml(message)}</h1><p>${escapeHtml(help)}</p>` });

export const problemBox = (message?: string, link?: PageLink): string =>
  message
    ? `<p class="problem" role="alert">${escapeHtml(message)}${link ? ` <a href="${escapeHtml(link.href)}" target="_blank" rel="noreferrer">${escapeHtml(link.text)}</a>` : ""}</p>`
    : "";

/** A value with a button that copies it. Needs COPY_BUTTONS as the page's script. */
export const copyBox = (value: string): string =>
  `<span class="copy"><code>${escapeHtml(value)}</code><button type="button" data-copy="${escapeHtml(value)}">Copy</button></span>`;

export const COPY_BUTTONS = `
for (const button of document.querySelectorAll("[data-copy]")) button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.textContent = "Copied";
    setTimeout(() => (button.textContent = "Copy"), 2000);
  } catch {
    getSelection().selectAllChildren(button.previousElementSibling);
  }
});
`;

/** Stops a second click while the next page loads, and resets the button when someone comes back. */
export const BUSY_BUTTON = `
const button = document.querySelector("form [type=submit]");
const label = button.textContent;
button.form.addEventListener("submit", () => { button.disabled = true; button.textContent = "One moment…"; });
addEventListener("pageshow", () => { button.disabled = false; button.textContent = label; });
`;

const STYLE = `
:root { color-scheme: light dark; --bg: #f6f5f2; --card: #fff; --text: #1d1c1a; --soft: #5f5c56; --line: #d9d6cf; --accent: #2f5d50; --on-accent: #fff; --bad: #a3261b; --bad-bg: #fbeae8; }
@media (prefers-color-scheme: dark) { :root { --bg: #171614; --card: #211f1d; --text: #f0eeea; --soft: #aaa69e; --line: #3b3834; --accent: #8fc9b6; --on-accent: #10211c; --bad: #ffb4aa; --bad-bg: #3a1f1c; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: flex; flex-direction: column; align-items: center; padding: 6vh 16px 24px; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, sans-serif; }
main { width: 100%; max-width: 480px; background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 28px; }
main.roomy { max-width: 620px; }
.brand { margin: 0 0 20px; font-size: 14px; color: var(--soft); }
h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.25; text-wrap: balance; }
h2 { margin: 24px 0 8px; font-size: 17px; }
p { margin: 0 0 14px; }
a { color: var(--accent); }
ol, ul { margin: 0 0 14px; padding-left: 22px; }
li { margin-bottom: 6px; }
.steps { margin-top: 18px; }
.steps li { margin-bottom: 14px; padding-left: 4px; }
label { display: block; font-weight: 600; margin: 18px 0 6px; }
input[type=text], input[type=password] { width: 100%; min-height: 46px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: inherit; font: inherit; }
button, .button { display: block; width: 100%; min-height: 48px; margin: 20px 0 0; padding: 12px 16px; border: 0; border-radius: 8px; background: var(--accent); color: var(--on-accent); font: inherit; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; }
button[disabled] { opacity: .6; cursor: default; }
.copy { display: flex; align-items: center; gap: 8px; margin: 8px 0; padding: 6px 6px 6px 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); }
.copy code { flex: 1; min-width: 0; padding: 0; }
.copy button { width: auto; min-width: 84px; min-height: 40px; margin: 0; padding: 6px 14px; }
summary { min-height: 44px; padding: 10px 0; cursor: pointer; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
code { font: 14px/1.5 ui-monospace, monospace; overflow-wrap: anywhere; background: var(--bg); border-radius: 4px; padding: 1px 4px; }
.note { color: var(--soft); font-size: 14px; margin: 14px 0 0; }
.problem { background: var(--bad-bg); color: var(--bad); border-radius: 8px; padding: 10px 12px; }
.problem a { color: inherit; font-weight: 600; }
.drop { display: grid; gap: 2px; place-items: center; padding: 32px 16px; border: 2px dashed var(--line); border-radius: 10px; font-weight: 400; cursor: pointer; }
.drop.over, .drop:focus-within { border-color: var(--accent); }
.drop strong { color: var(--accent); }
.files { list-style: none; padding: 0; }
.files li { display: grid; grid-template-columns: 1fr auto; gap: 2px 12px; padding: 10px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
.files progress { grid-column: 1 / -1; width: 100%; accent-color: var(--accent); }
.files .bad { grid-column: 1 / -1; color: var(--bad); }
.hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
p.hidden { display: none; }
footer { max-width: 480px; margin-top: 18px; color: var(--soft); font-size: 13px; text-align: center; }
`;
