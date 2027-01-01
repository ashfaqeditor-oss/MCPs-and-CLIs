import { z } from "zod";
import { UserError } from "../errors.ts";
import {
  IMAGE_SHAPES,
  IMAGE_SIZES,
  imageJob,
  MODELS,
  upscaleJob,
  VIDEO_SHAPES,
  VIDEO_SIZES,
  videoEditJob,
  videoJob,
} from "../google/requests.ts";
import { type Caller, resolveInput, resolveInputs } from "../inputs.ts";
import { type Item, type ItemKind, type Job, newItem } from "../library.ts";
import { addTool, follow, itemResult, launch, titleFrom, type Toolbox } from "./common.ts";

const reference = z.string().min(1).max(2000);
const FILE_HELP = "A library ID such as img_…, or a public https link.";
const title = z.string().max(80).optional().describe("A short name for the library and the file.");
const model = z.string().max(100).optional().describe("Leave out. Only for when the person names another Google model ID.");
const prompt = z.string().min(1).max(20_000);

/** How long to hold the call open. Netlify ends a request after 60 seconds. */
const SHORT_WAIT = 40;
/** Long enough to catch a refused prompt, short enough to keep the chat moving. */
const QUICK_LOOK = 6;

interface Order {
  kind: ItemKind;
  prompt: string;
  title?: string;
  settings: Record<string, string | undefined | false>;
  job: Job;
  from?: string;
  seconds?: number;
  wait: number;
}

async function make(caller: Caller, order: Order) {
  const settings = Object.fromEntries(Object.entries(order.settings).filter((entry): entry is [string, string] => Boolean(entry[1])));
  const item = newItem(order.kind, {
    prompt: order.prompt,
    title: titleFrom(order.prompt, order.title),
    model: order.job.body.model,
    settings,
    job: order.job,
    from: order.from,
    seconds: order.seconds,
  });
  await launch(caller, item);
  return itemResult(caller, (await follow(caller, item.id, order.wait)) ?? item);
}

export function addMediaTools(toolbox: Toolbox): void {
  const { caller } = toolbox;

  addTool(toolbox, "generate_image", {
    title: "Make or edit an image",
    description:
      "Makes images with Google's Nano Banana, or edits pictures passed in `references`. " +
      "Use it for photos, art, logos, posters with readable text, product shots and cut-outs. " +
      "Each picture costs about $0.03 at 1K, $0.05 at 2K, $0.11 at 4K and $0.34 at 8K.",
    viewer: true,
    input: z.object({
      prompt: prompt.describe("What to show. For an edit, say what to change and what to keep."),
      references: z
        .array(reference)
        .max(14)
        .optional()
        .describe(`Pictures to edit, or to copy a person, product or style from, in the order the prompt mentions them. ${FILE_HELP}`),
      shape: z.enum(IMAGE_SHAPES).optional().describe("Width:height. Leave out to keep the shape of the first reference."),
      size: z.enum(IMAGE_SIZES).default("1K").describe("Use 1K unless the person needs more."),
      count: z.number().int().min(1).max(4).default(1).describe("How many versions to make. Each one is charged."),
      transparent: z.boolean().default(false).describe("Leave the background out, for logos, stickers and cut-outs."),
      quality: z.enum(["fast", "standard", "best"]).optional().describe("How much the model plans first. Use best for text, diagrams and busy scenes."),
      format: z.enum(["png", "jpeg"]).default("png"),
      title,
      model,
    }),
    async run(args) {
      const references = await resolveInputs(caller, args.references, ["image"]);
      return make(caller, {
        kind: "image",
        prompt: args.prompt,
        title: args.title,
        settings: { size: args.size, shape: args.shape, background: args.transparent && "transparent" },
        job: imageJob({ ...args, model: args.model ?? MODELS.image, references: plain(references) }),
        from: references[0]?.item?.id,
        wait: SHORT_WAIT,
      });
    },
  });

  addTool(toolbox, "upscale_image", {
    title: "Upscale an image",
    description:
      "Makes a picture larger and sharper without changing what it shows. For 8K, start from a picture that is at least 2K. Costs as much as a new picture of that size.",
    viewer: true,
    input: z.object({ image: reference.describe(FILE_HELP), size: z.enum(["2K", "4K", "8K"]).default("4K"), title }),
    async run({ image, size, title: name }) {
      const source = await resolveInput(caller, image, ["image"]);
      return make(caller, {
        kind: "image",
        prompt: `Upscaled to ${size}`,
        title: name ?? source.item?.title ?? source.file.name,
        settings: { size },
        job: upscaleJob({ image: plain([source])[0]!, size, model: MODELS.image }),
        from: source.item?.id,
        wait: SHORT_WAIT,
      });
    },
  });

  addTool(toolbox, "generate_video", {
    title: "Make a video",
    description:
      "Makes a video with sound with Google's Gemini Omni. Starts from words alone, a first frame, a first and last frame, or reference pictures and clips. " +
      "Takes one to five minutes and the player fills in by itself. Costs about $0.07 a second at 720p, $0.02 at 360p, $0.10 at 1080p and $0.21 at 4K, so say the price before making several.",
    viewer: true,
    input: z.object({
      prompt: prompt.describe(
        "The action, camera, light and sound. Put speech in quotes. Say “single continuous shot” to avoid cuts. Timings such as [0-3s] work.",
      ),
      seconds: z.number().int().min(3).max(15).default(8).describe("Length. Up to 10 with a last frame."),
      shape: z.enum(VIDEO_SHAPES).default("16:9").describe("16:9 for landscape, 9:16 for phones, Reels, Shorts and TikTok."),
      resolution: z.enum(VIDEO_SIZES).default("720p").describe("Use 720p unless the person needs more. 360p is good for trying out ideas."),
      first_frame: reference.optional().describe(`The picture the video starts from. ${FILE_HELP}`),
      last_frame: reference.optional().describe("The picture it ends on. Needs a first frame. Use the same picture for both to make a loop."),
      reference_images: z.array(reference).max(6).optional().describe("Pictures of people, products, places or styles to use. Say in the prompt what each is for."),
      reference_videos: z.array(reference).max(3).optional().describe("Short clips to copy movement or camera work from. About 3 seconds each works best."),
      title,
      model,
    }),
    async run(args) {
      const [firstFrame, lastFrame, images, videos] = await Promise.all([
        args.first_frame ? resolveInput(caller, args.first_frame, ["image"]) : undefined,
        args.last_frame ? resolveInput(caller, args.last_frame, ["image"]) : undefined,
        resolveInputs(caller, args.reference_images, ["image"]),
        resolveInputs(caller, args.reference_videos, ["video"]),
      ]);
      return make(caller, {
        kind: "video",
        prompt: args.prompt,
        title: args.title,
        settings: { length: `${args.seconds} s`, shape: args.shape, resolution: args.resolution },
        seconds: args.seconds,
        job: videoJob({
          prompt: args.prompt,
          model: args.model ?? MODELS.video,
          seconds: args.seconds,
          shape: args.shape,
          resolution: args.resolution,
          firstFrame: firstFrame && plain([firstFrame])[0],
          lastFrame: lastFrame && plain([lastFrame])[0],
          images: plain(images),
          videos: plain(videos),
        }),
        from: firstFrame?.item?.id,
        wait: QUICK_LOOK,
      });
    },
  });

  addTool(toolbox, "edit_video", {
    title: "Edit or extend a video",
    description:
      "Changes a video of up to 15 seconds, or adds 3 to 10 seconds to its end, up to 30 seconds in total. Works best on videos made here: " +
      "Google doesn't allow it for uploaded clips in Europe and some US states. Charged by the second, like a new video.",
    viewer: true,
    input: z.object({
      video: reference.describe(FILE_HELP),
      mode: z.enum(["edit", "extend"]).default("edit"),
      prompt: prompt.describe("Keep edits short, such as “Make it snow. Keep everything else the same.” To extend, say what happens next."),
      seconds: z.number().int().min(3).max(10).default(8).describe("How much to add. Only used to extend."),
      reference_images: z.array(reference).max(6).optional().describe("Pictures of something to bring in. Say in the prompt what each is for."),
      resolution: z.enum(VIDEO_SIZES).optional().describe("Leave out to keep the same one."),
      title,
      model,
    }),
    async run(args) {
      const source = await resolveInput(caller, args.video, ["video"]);
      const images = await resolveInputs(caller, args.reference_images, ["image"]);
      const before = source.item;
      const total = args.mode === "extend" && before?.seconds ? before.seconds + args.seconds : before?.seconds;
      if (args.mode === "extend" && total && total > 30) {
        throw new UserError(`That would make the video ${total} seconds long. Google's limit is 30.`, "Add fewer seconds, or start a new video from its last frame.");
      }
      if (args.mode === "edit" && total && total > 15) {
        throw new UserError(`This video is ${total} seconds long. Google can edit up to 15.`, "Edit the shorter video it was made from, then extend that one again.");
      }
      const resolution = args.resolution ?? before?.settings.resolution;
      return make(caller, {
        kind: "video",
        prompt: args.prompt,
        title: args.title ?? before?.title,
        settings: { length: total ? `${total} s` : undefined, shape: before?.settings.shape, resolution },
        seconds: total,
        job: videoEditJob({
          prompt: args.prompt,
          model: args.model ?? MODELS.video,
          mode: args.mode,
          source: plain([source])[0]!,
          googleId: before?.kind === "video" ? before.googleId : undefined,
          images: plain(images),
          seconds: args.seconds,
          shape: before?.settings.shape,
          resolution,
        }),
        from: before?.id,
        wait: QUICK_LOOK,
      });
    },
  });
}

/** Only the file itself goes into the saved job, not the library item around it. */
const plain = (inputs: { file: Item["files"][number]; as: Job["inputs"][number]["as"] }[]): Job["inputs"] =>
  inputs.map(({ file, as }) => ({ file, as }));
