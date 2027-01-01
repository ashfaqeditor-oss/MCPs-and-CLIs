import { z } from "zod";
import { UserError } from "../errors.ts";
import {
  IMAGE_SHAPES,
  IMAGE_SIZES,
  imageJob,
  MODELS,
  musicJob,
  speechJob,
  upscaleJob,
  VIDEO_SHAPES,
  VIDEO_SIZES,
  videoEditJob,
  videoJob,
  VOICES,
} from "../google/requests.ts";
import { type Caller, resolveInput, resolveInputs } from "../inputs.ts";
import { type GenerateJob, type Item, type ItemKind, newItem } from "../library.ts";
import { addTool, follow, itemResult, launch, titleFrom, type Toolbox } from "./common.ts";

const reference = z.string().min(1).max(2000);
const FILE_HELP = "A library ID such as img_…, or a public https link.";
const title = z.string().max(80).optional().describe("A short name for the library and the file.");
const model = z.string().max(100).optional();
const prompt = z.string().min(1).max(20_000);

/** How long to hold the call open. Netlify ends a request after 60 seconds. */
const SHORT_WAIT = 40;
/** Long enough to catch a refused key or prompt, short enough to keep the chat moving. */
const QUICK_LOOK = 6;

interface Order {
  kind: ItemKind;
  prompt: string;
  title?: string;
  settings: Record<string, string | undefined | false>;
  job: GenerateJob;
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
      model: model.describe("Leave out for Nano Banana 3. list_models shows the others."),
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
      "Makes a video with sound using Google's Omni, the kind of model behind Flow. Starts from words alone, a first frame, a first and last frame, or reference pictures and clips. " +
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
      model: model.describe("Leave out for Gemini Omni. list_models shows the others."),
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

  addTool(toolbox, "generate_music", {
    title: "Make a song",
    description:
      "Makes a full song or an instrumental with Google's Lyria, from about 45 seconds to 5 minutes, or changes a song made here. " +
      "Takes one to three minutes. Each song, and each change, costs $0.10. Describe the style: naming a real artist is often refused.",
    viewer: true,
    input: z.object({
      prompt: prompt.describe("Genre, mood, tempo, instruments and voice. For a change, say what to change and where, such as “from 0:40 to 0:55”."),
      lyrics: z.string().max(8000).optional().describe("Words to sing, with [Verse] and [Chorus] marks. Leave out to let the model write them."),
      instrumental: z.boolean().default(false).describe("No singing."),
      seconds: z.number().int().min(15).max(300).optional().describe("Roughly how long it should be."),
      edit_of: reference.optional().describe("The mus_… ID of a song made here to change."),
      reference: reference.optional().describe(`An instrumental track to follow, or to remix, extend or add vocals to, or a picture to turn into music. Say which in the prompt. Tracks with singing are refused. ${FILE_HELP}`),
      format: z.enum(["mp3", "wav"]).default("mp3"),
      title,
      model: model.describe("Leave out for Lyria 4. lyria-3-clip-preview makes cheaper 30-second clips."),
    }),
    async run(args) {
      const inspiration = args.reference ? await resolveInput(caller, args.reference, ["audio", "image"]) : undefined;
      const earlier = args.edit_of ? await resolveInput(caller, args.edit_of, ["audio"]) : undefined;
      if (earlier && !(earlier.item?.kind === "music" && earlier.item.googleId)) {
        throw new UserError("Only songs made here can be changed.", "To follow another track, pass it as `reference` instead.");
      }
      const fallback = inspiration?.as === "image" ? MODELS.musicFromImage : (earlier?.item?.model ?? MODELS.music);
      return make(caller, {
        kind: "music",
        prompt: args.prompt,
        title: args.title ?? earlier?.item?.title,
        settings: { style: args.instrumental && "instrumental", length: args.seconds ? `about ${args.seconds} s` : undefined, format: args.format },
        job: musicJob({
          ...args,
          model: args.model ?? fallback,
          references: inspiration ? plain([inspiration]) : [],
          edits: earlier && { source: plain([earlier])[0]!, googleId: earlier.item!.googleId! },
        }),
        from: earlier?.item?.id ?? inspiration?.item?.id,
        wait: QUICK_LOOK,
      });
    },
  });

  const voices = Object.entries(VOICES).map(([name, sound]) => `${name} (${sound})`).join(", ");
  addTool(toolbox, "generate_speech", {
    title: "Turn text into speech",
    description:
      "Reads text aloud, word for word, for voice-overs, or performs a dialogue between two speakers. Works in many languages. Costs about $0.03 a minute, or nothing with a free key.",
    viewer: true,
    input: z.object({
      text: z.string().max(20_000).optional().describe("Exactly what to say. Only <short pause>, <laugh>, <sigh>, <breath> and similar marks are acted out. Leave out for a dialogue."),
      dialogue: z
        .array(z.object({ speaker: z.string().min(1).max(40), text: z.string().min(1).max(5000), style: z.string().max(200).optional() }))
        .max(100)
        .optional()
        .describe("The lines of a conversation between two people, in order."),
      voice: z.string().max(60).default("Kore").describe(`For text. ${voices}, or another Gemini voice.`),
      voices: z.array(z.object({ speaker: z.string(), voice: z.string().max(60) })).max(2).optional().describe("For a dialogue: who gets which voice."),
      style: z.string().max(300).optional().describe("For text: the delivery in a few words, such as “calm and slow”."),
      language: z.string().max(20).optional().describe("A code such as en-US or ur-PK. Leave out to detect it."),
      title,
      model: model.describe("Leave out for Gemini Flash TTS."),
    }),
    async run(args) {
      if (Boolean(args.text) === Boolean(args.dialogue?.length)) throw new UserError("Give either `text` or `dialogue`.");
      const speakers = [...new Set(args.dialogue?.map((line) => line.speaker))];
      if (speakers.length > 2) throw new UserError("A dialogue can have two speakers at most.", "Make the other voices separately.");
      const cast = speakers.map((speaker, i) => ({
        speaker,
        voice: args.voices?.find((entry) => entry.speaker === speaker)?.voice ?? ["Kore", "Puck"][i]!,
      }));
      const lines = args.dialogue ?? [{ text: args.text!, style: args.style }];
      return make(caller, {
        kind: "speech",
        prompt: lines.map((line) => ("speaker" in line ? `${line.speaker}: ${line.text}` : line.text)).join("\n"),
        title: args.title,
        settings: { voice: cast.length ? cast.map(({ speaker, voice }) => `${speaker}: ${voice}`).join(", ") : args.voice, style: args.style },
        job: speechJob({
          lines,
          voices: cast.length ? cast : [{ voice: args.voice }],
          language: args.language,
          model: args.model ?? MODELS.speech,
        }),
        wait: SHORT_WAIT,
      });
    },
  });
}

/** Only the file itself goes into the saved job, not the library item around it. */
const plain = (inputs: { file: Item["files"][number]; as: GenerateJob["inputs"][number]["as"] }[]): GenerateJob["inputs"] =>
  inputs.map(({ file, as }) => ({ file, as }));
