// Shared with the edge function that serves files, so it must not import anything.

/**
 * Files are stored in parts of this size. Blobs can't be read from the middle, and a video player
 * jumps around, so small parts mean only the needed piece is fetched.
 */
export const PART_BYTES = 4 * 1024 * 1024;

/** Stored with every part, so any one of them is enough to answer a request. */
export interface PartInfo {
  mime: string;
  size: number;
  name: string;
}
