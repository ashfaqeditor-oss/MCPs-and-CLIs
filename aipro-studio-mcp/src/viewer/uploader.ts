// Sends files to the upload link. Used by the player in the chat and by the upload page.

const SMALL = 4 * 1024 * 1024;
const AT_ONCE = 3;

export interface Uploaded {
  id: string;
  name: string;
}

async function call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, init);
      const body = response.status === 204 ? {} : ((await response.json().catch(() => ({}))) as Record<string, unknown>);
      if (response.ok) return body;
      if (response.status < 500 && response.status !== 429) throw new Refused(String(body.error ?? "The file was refused."));
    } catch (error) {
      if (error instanceof Refused) throw error;
    }
    if (attempt === 4) throw new Error("The connection failed. Try again.");
    await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
  }
}
class Refused extends Error {}

/** Uploads one file and reports progress from 0 to 1. */
export async function uploadFile(link: string, file: File, onProgress: (done: number) => void): Promise<Uploaded> {
  onProgress(0);
  if (file.size <= SMALL) {
    const result = await call(`${link}/${encodeURIComponent(file.name || "file")}`, {
      method: "PUT",
      headers: { "Content-Type": file.type || "application/octet-stream" },
      body: file,
    });
    onProgress(1);
    return result as unknown as Uploaded;
  }

  const post = (body: object) => call(link, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
  const { upload, parts, partBytes } = (await post({
    name: file.name,
    type: file.type,
    size: file.size,
    head: btoa(Array.from(head, (byte) => String.fromCharCode(byte)).join("")),
  })) as { upload: string; parts: number; partBytes: number };

  let next = 0;
  let sent = 0;
  const sendParts = async () => {
    while (next < parts) {
      const part = next++;
      await call(`${link}?part=${part}&upload=${upload}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: file.slice(part * partBytes, (part + 1) * partBytes),
      });
      onProgress(++sent / (parts + 1));
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, sendParts));
  const result = await post({ upload });
  onProgress(1);
  return result as unknown as Uploaded;
}
