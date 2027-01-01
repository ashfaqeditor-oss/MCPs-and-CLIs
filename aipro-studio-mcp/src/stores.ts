import { getStore, type Store } from "@netlify/blobs";

// Strong consistency: a job written by one function must be visible to the next one at once.
const open = (name: string): Store => getStore({ name, consistency: "strong" });

/** The site's own secret. */
export const systemStore = () => open("system");
/** OAuth clients, one-time codes and connections. */
export const loginStore = () => open("logins");
/** One JSON record per generation or upload. */
export const libraryStore = () => open("library");
/** File bytes, split into parts. */
export const mediaStore = () => open("media");
/** Encrypted Google Colab links. */
export const colabStore = () => open("colab");
