import { uploadFile } from "./uploader.ts";

const input = document.querySelector<HTMLInputElement>("#files")!;
const drop = document.querySelector<HTMLElement>("#drop")!;
const list = document.querySelector<HTMLElement>("#list")!;
const done = document.querySelector<HTMLElement>("#done")!;
const link = location.origin + location.pathname.split("/").slice(0, 3).join("/");

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, text = "", className = ""): HTMLElementTagNameMap[Tag] {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

async function add(file: File): Promise<void> {
  const row = element("li");
  const state = element("span", "0%");
  const bar = element("progress");
  bar.max = 1;
  bar.value = 0;
  bar.setAttribute("aria-label", `Sending ${file.name}`);
  row.append(element("span", file.name), state, bar);
  list.append(row);
  try {
    await uploadFile(link, file, (part) => {
      bar.value = part;
      state.textContent = `${Math.round(part * 100)}%`;
    });
    state.textContent = "Added";
    bar.remove();
    done.classList.remove("hidden");
  } catch (error) {
    state.textContent = "Not added";
    bar.remove();
    row.append(element("span", error instanceof Error ? error.message : "The upload failed.", "bad"));
  }
}

async function addAll(files: Iterable<File>): Promise<void> {
  for (const file of files) await add(file);
}

input.addEventListener("change", () => {
  void addAll([...(input.files ?? [])]);
  input.value = "";
});
for (const type of ["dragenter", "dragover"]) {
  addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add("over");
  });
}
for (const type of ["dragleave", "drop"]) addEventListener(type, () => drop.classList.remove("over"));
addEventListener("drop", (event) => {
  event.preventDefault();
  void addAll([...(event.dataTransfer?.files ?? [])]);
});
