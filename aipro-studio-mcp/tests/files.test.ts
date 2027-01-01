import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, test } from "vitest";
import { checkLink, isPublicAddress } from "../src/fetch-public.ts";
import { safeName, sniff } from "../src/filetypes.ts";
import { saveMedia } from "../src/media.ts";
import { PART_BYTES } from "../src/parts.ts";
import { uploadFile } from "../src/viewer/uploader.ts";
import { openChat } from "./chat.ts";
import { SAMPLES } from "./google.ts";
import { call } from "./sign-in.ts";

const chat = openChat();

describe("serving files", () => {
  const size = PART_BYTES * 2 + 1000;
  const bytes = new Uint8Array(randomBytes(size));
  let url = "";
  beforeAll(async () => {
    url = `${chat.site.origin}/media/${(await saveMedia(bytes, "video/mp4", "my film.mp4")).id}.mp4`;
  });
  const get = (range?: string) => fetch(url, { headers: range ? { Range: range } : {} });
  const body = async (response: Response) => Buffer.from(await response.arrayBuffer());

  test("a whole file arrives unchanged", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-length")).toBe(String(size));
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect((await body(response)).equals(bytes)).toBe(true);
  });

  test.each([
    ["the first bytes", "bytes=0-1", 0, 1],
    ["across two parts", `bytes=${PART_BYTES - 5}-${PART_BYTES + 5}`, PART_BYTES - 5, PART_BYTES + 5],
    ["from the middle to the end", `bytes=${PART_BYTES + 7}-`, PART_BYTES + 7, size - 1],
    ["the last bytes", "bytes=-100", size - 100, size - 1],
    ["more than there is", `bytes=${size - 10}-${size + 50}`, size - 10, size - 1],
  ])("a player can ask for %s", async (_, range, start, end) => {
    const response = await get(range);
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(`bytes ${start}-${end}/${size}`);
    expect((await body(response)).equals(bytes.subarray(start, end + 1))).toBe(true);
  });

  test("an impossible range, an unknown file and a download behave as browsers expect", async () => {
    expect((await get(`bytes=${size}-`)).status).toBe(416);
    expect((await fetch(`${chat.site.origin}/media/${"0".repeat(26)}.mp4`)).status).toBe(404);
    expect((await fetch(`${chat.site.origin}/media/../secret`)).status).toBe(404);
    const download = await fetch(`${url}?download=1`, { method: "HEAD" });
    expect(download.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''my%20film.mp4");
    const etag = download.headers.get("etag")!;
    expect((await fetch(url, { headers: { "If-None-Match": etag } })).status).toBe(304);
  });
});

describe("adding files", () => {
  const openBox = async (): Promise<string> => (await call(chat.client, "upload_media")).data.upload.page;
  const uploads = async () => (await call(chat.client, "list_generations", { kind: "upload" })).data.items;

  test("a small file goes in one request, and can then be used", async () => {
    const response = await fetch(`${await openBox()}/My%20photo.jpg`, { method: "PUT", body: new Uint8Array(SAMPLES.png) });
    const { id, name } = await response.json();
    expect(name).toBe("My-photo.png");
    expect((await chat.make("generate_image", { prompt: "Add a hat", references: [id] })).data.item.status).toBe("done");
  });

  test("a big file goes in parts and comes back unchanged", async () => {
    const big = Buffer.concat([SAMPLES.mp4, randomBytes(PART_BYTES * 2)]);
    const progress: number[] = [];
    const { id } = await uploadFile(await openBox(), new File([big], "holiday.mp4", { type: "video/mp4" }), (part) => progress.push(part));
    expect(progress.at(-1)).toBe(1);
    const [item] = await uploads();
    expect(item).toMatchObject({ id, title: "holiday.mp4" });
    expect(Buffer.from(await (await fetch(item.files[0].url)).arrayBuffer()).equals(big)).toBe(true);
  });

  test("files that could harm someone, and wrong labels, are refused", async () => {
    const box = await openBox();
    for (const [name, content, type] of [
      ["page.html", "<!doctype html><script>alert(1)</script>", "text/html"],
      ["photo.png", "<svg onload=alert(1)>", "image/png"],
      ["song.mp3", "ID3\x04", "audio/mpeg"],
      ["app.exe", "MZ\0\0", "application/octet-stream"],
    ]) {
      const response = await fetch(`${box}/${name}`, { method: "PUT", body: content, headers: { "Content-Type": type! } });
      expect(response.status, name).toBe(400);
    }
  });

  test("a file that turns out different from how it was announced is refused", async () => {
    const box = await openBox();
    const send = (body: object) => fetch(box, { method: "POST", body: JSON.stringify(body) });
    const { upload } = await (await send({ name: "a.png", type: "image/png", size: 200, head: SAMPLES.png.toString("base64") })).json();
    expect((await send({ upload })).status).toBe(400);
    await fetch(`${box}?part=0&upload=${upload}`, { method: "PUT", body: "<script>".padEnd(200) });
    expect((await send({ upload })).status).toBe(400);
  });

  test("an invented or expired link doesn't work", async () => {
    expect((await fetch(`${chat.site.origin}/upload/made-up/a.png`, { method: "PUT", body: "x" })).status).toBe(410);
    expect(await (await fetch(`${chat.site.origin}/upload/made-up`)).text()).toContain("has expired");
  });
});

describe("links from the web", () => {
  test.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "192.168.1.1", "172.20.0.1", "0.0.0.0", "100.64.1.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"])("%s is private", (address) =>
    expect(isPublicAddress(address)).toBe(false),
  );
  test.each(["8.8.8.8", "142.250.1.1", "2607:f8b0::1"])("%s is public", (address) => expect(isPublicAddress(address)).toBe(true));
  test.each(["http://example.com/a.png", "https://127.0.0.1/a.png", "https://localhost/a.png", "https://[::1]/a", "file:///etc/passwd", "img_nope"])("%s is refused", (link) =>
    expect(() => checkLink(link)).toThrow(),
  );
});

test("names and types are cleaned up", () => {
  expect(safeName("../../etc/pass wd.png", "image/png")).toBe("etc-pass-wd.png");
  expect(safeName("میرا ویڈیو.mov", "video/quicktime")).toBe("میرا-ویڈیو.mov");
  expect(safeName("???", "video/mp4")).toBe("file.mp4");
  expect(sniff(new Uint8Array(SAMPLES.mp4))).toBe("video/mp4");
  expect(sniff(new TextEncoder().encode("\0\0\0\x18ftypM4A "))).toBeUndefined();
  expect(sniff(new TextEncoder().encode("hello"))).toBeUndefined();
});
