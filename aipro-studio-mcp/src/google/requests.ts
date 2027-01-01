import { UserError } from "../errors.ts";
import type { Job, JobInput } from "../library.ts";
import type { ContentPart } from "./gemini.ts";

export const MODELS = { image: "gemini-nano-banana-3", video: "gemini-omni-1.2-flash" } as const;

export const IMAGE_SHAPES = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:4", "4:1", "1:8", "8:1"] as const;
export const IMAGE_SIZES = ["1K", "2K", "4K", "8K"] as const;
export const VIDEO_SHAPES = ["16:9", "9:16"] as const;
export const VIDEO_SIZES = ["360p", "720p", "1080p", "4k"] as const;

const text = (value: string): ContentPart => ({ type: "text", text: value });

const limit = (items: unknown[], max: number, what: string): void => {
  if (items.length > max) throw new UserError(`At most ${max} ${what} can be used here.`);
};

// ---------------------------------------------------------------- images

export interface ImageRequest {
  prompt: string;
  model: string;
  count: number;
  size: string;
  shape?: string;
  transparent: boolean;
  format: "png" | "jpeg";
  quality?: "fast" | "standard" | "best";
  references: JobInput[];
}

const THINKING = { fast: "minimal", standard: "medium", best: "high" };

export function imageJob(request: ImageRequest): Job {
  limit(request.references, 14, "reference images");
  if (request.transparent && request.format !== "png") throw new UserError("A transparent background needs the PNG format.");
  return {
    inputs: request.references,
    runs: Array.from({ length: request.count }, () => ({})),
    body: {
      model: request.model,
      input: [text(request.prompt)],
      response_format: {
        type: "image",
        image_size: request.size,
        mime_type: `image/${request.format}`,
        ...(request.shape && { aspect_ratio: request.shape }),
        ...(request.transparent && { background: "transparent" }),
      },
      ...(request.quality && { generation_config: { thinking_level: THINKING[request.quality] } }),
    },
  };
}

/** Upscaling takes only the image: Google rejects a prompt or a shape here. */
export function upscaleJob(request: { image: JobInput; size: string; model: string }): Job {
  return {
    inputs: [request.image],
    runs: [{}],
    body: {
      model: request.model,
      input: [],
      response_format: { type: "image", image_size: request.size, mime_type: "image/png" },
      generation_config: { image_config: { task: "upscale" } },
    },
  };
}

// ---------------------------------------------------------------- video

export interface VideoRequest {
  prompt: string;
  model: string;
  seconds: number;
  shape: string;
  resolution: string;
  firstFrame?: JobInput;
  lastFrame?: JobInput;
  images: JobInput[];
  videos: JobInput[];
}

export function videoJob(request: VideoRequest): Job {
  const { firstFrame, lastFrame, images, videos, seconds } = request;
  if (lastFrame && !firstFrame) throw new UserError("A last frame only works together with a first frame.");
  if (lastFrame && seconds > 10) throw new UserError("A video with a first and a last frame can be up to 10 seconds long.");
  limit(images, 6, "reference images");
  if (videos.length > 1 && seconds > 10) throw new UserError("Videos longer than 10 seconds can use only one reference video.");
  limit(videos, 3, "reference videos");
  return {
    inputs: [firstFrame, lastFrame, ...images, ...videos].filter((input): input is JobInput => input !== undefined),
    runs: [{}],
    body: {
      model: request.model,
      input: [text(withFrameHint(request))],
      response_format: {
        type: "video",
        delivery: "uri",
        aspect_ratio: request.shape,
        duration: `${seconds}s`,
        resolution: request.resolution,
      },
    },
  };
}

/** The model learns what each picture is for from plain words, so say it when the prompt doesn't. */
function withFrameHint({ prompt, firstFrame, lastFrame, images }: VideoRequest): string {
  if (!firstFrame || /(starting|first|opening) frame/i.test(prompt)) return prompt;
  if (lastFrame && lastFrame.file.id === firstFrame.file.id) {
    return `${prompt} Use the first image as both the starting frame and the final frame.`;
  }
  if (lastFrame) return `${prompt} Use the first image as the starting frame and the second image as the final frame.`;
  return `${prompt} Use ${images.length ? "the first" : "this"} image as the starting frame.`;
}

export interface VideoEditRequest {
  prompt: string;
  model: string;
  mode: "edit" | "extend";
  source: JobInput;
  /** Google's ID of the source, when it was made here. */
  googleId?: string;
  images: JobInput[];
  seconds?: number;
  shape?: string;
  resolution?: string;
}

export function videoEditJob(request: VideoEditRequest): Job {
  limit(request.images, 6, "reference images");
  const { mode, prompt, source, googleId, images } = request;
  const extending = mode === "extend";
  const words = extending && !/\b(extend|continu\w*|keep going)\b/i.test(prompt) ? `Extend this video. ${prompt}`.trim() : prompt;
  return {
    inputs: googleId ? images : [...images, source],
    ...(googleId && { continues: { googleId, fallback: source } }),
    runs: [{}],
    body: {
      model: request.model,
      input: [text(words)],
      response_format: {
        type: "video",
        delivery: "uri",
        ...(request.shape && { aspect_ratio: request.shape }),
        ...(extending && { duration: `${request.seconds ?? 10}s` }),
        ...(request.resolution && { resolution: request.resolution }),
      },
    },
  };
}
