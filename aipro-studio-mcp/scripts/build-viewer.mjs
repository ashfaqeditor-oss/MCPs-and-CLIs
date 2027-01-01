// Packs the in-chat player and the upload page's script into TypeScript modules, so the functions
// can serve them without reading files or loading anything from another site.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

const folder = new URL("../src/generated/", import.meta.url);
const source = new URL("../src/viewer/", import.meta.url);

async function bundle(name) {
  const { outputFiles } = await build({
    entryPoints: [new URL(name, source).pathname],
    bundle: true,
    minify: true,
    write: false,
    format: "esm",
    target: ["chrome120", "safari17.2", "firefox121"],
    legalComments: "none",
    logLevel: "warning",
  });
  // A closing tag inside the code would end the script element early.
  return outputFiles[0].text.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

const [script, uploadScript, css] = await Promise.all([bundle("viewer.ts"), bundle("upload-page.ts"), readFile(new URL("viewer.css", source), "utf8")]);
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>AI Pro Studio</title>
<style>${css}</style>
</head>
<body>
<main></main>
<script type="module">${script}</script>
</body>
</html>`;

await mkdir(folder, { recursive: true });
await writeFile(new URL("viewer.ts", folder), `export const viewerHtml = ${JSON.stringify(html)};\n`);
await writeFile(new URL("upload-page.ts", folder), `export const uploadPageScript = ${JSON.stringify(uploadScript)};\n`);
console.log(`Player: ${Math.round(html.length / 1024)} KB. Upload page script: ${(uploadScript.length / 1024).toFixed(1)} KB.`);
