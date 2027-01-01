# AI Pro Studio

A connector (remote MCP server) that brings Google's AI tools into Claude and other chat apps. Ask for a picture, a video, a song or a voice, and it appears in the conversation, in a player you can use right there. You don't have to open Flow, Gemini or Colab.

It runs on Netlify's free plan. Everyone who connects uses their own Gemini API key.

This is an independent project. It isn't made or endorsed by Google.

## What it can do

| Ask for | Tools | Made with |
| --- | --- | --- |
| Images: new, edited, from references, upscaled to 8K | `generate_image`, `upscale_image` | Nano Banana |
| Video with sound: from words, a first and last frame, or references. Edit and extend it | `generate_video`, `edit_video` | Gemini Omni |
| Songs and instrumentals, with your lyrics or the model's | `generate_music` | Lyria |
| Speech, including two people talking | `generate_speech` | Gemini TTS |
| Answers from Gemini, also about files, YouTube videos and the web | `ask_gemini` | Gemini |
| Python on a Colab machine, with a GPU if you like | `connect_colab`, `colab_run`, `colab_status`, `colab_stop` | Google Colab |
| Your library, uploads and account | `list_generations`, `get_generation`, `delete_generation`, `upload_media`, `list_models`, `account` | This server |

Results can feed each other: make an image, turn it into a video, then extend the video.

## Connect

Your link is the address of your site followed by `/mcp`, for example `https://your-site.netlify.app/mcp`. The home page of the site shows it with a copy button.

**Claude on the web, desktop or phone**

1. Open [Connectors](https://claude.ai/customize/connectors), choose **Add**, then **Add custom connector**.
2. Paste the link, choose **Continue**, then **Add**.
3. Choose **Connect** and paste your Gemini API key. You can [create one in Google AI Studio](https://aistudio.google.com/apikey).

**Claude Code**

```bash
claude mcp add --transport http aipro-studio https://your-site.netlify.app/mcp
```

Then type `/mcp` and sign in.

ChatGPT, Cursor and VS Code can connect with the same link.

## What it costs

Google charges what you make to your own key. Images, video and music need billing turned on for the key's project.

| | Price in January 2027 |
| --- | --- |
| Image | $0.03 at 1K, $0.05 at 2K, $0.11 at 4K, $0.34 at 8K |
| Video, per second | $0.02 at 360p, $0.07 at 720p, $0.10 at 1080p, $0.21 at 4K |
| Song | $0.10 |
| Speech, per minute | $0.03, or free with a free key |
| Gemini answers | Free with a free key, within its limits |

See [Google's current prices](https://ai.google.dev/gemini-api/docs/pricing) and [your spending](https://aistudio.google.com/spend). Netlify counts compute, traffic and deploys against the plan of the site's owner.

**With Google AI Pro**, your plan [includes $10 a month](https://ai.google.dev/gemini-api/docs/google-ai-plans) for the Gemini API, and it works here. In [Google AI Studio](https://aistudio.google.com/), choose **Claim monthly credits**, set up billing (the first time, Google usually wants a $5 deposit), and connect with the key from that project.

The credits inside Flow, Flow Music and the Gemini app are separate. Google offers no public way to use them outside its own apps, so this server reaches the same families of models through the Gemini API.

## Google Colab

Google only lets registered apps use Colab, so you register your own once. Ask the chat to connect Colab and it gives you a private page with the steps. It's free and takes about five minutes.

## Your key and your files

- The Gemini key is stored encrypted inside the chat app's sign-in. The server doesn't keep a copy.
- Your library belongs to your key. Connect another key and you start an empty library.
- Files have addresses that can't be guessed, but anyone who has one can open it.
- `delete_generation` removes an item and its files for good.
- Only known chat apps can receive a sign-in, so a stranger can't register an app of their own and collect keys.

## Host your own

1. Fork this repository and [import it in Netlify](https://app.netlify.com/start). Set the base directory to `aipro-studio-mcp`.
2. Deploy. There is nothing to configure: the site creates its own secret on first use.
3. New Netlify projects can start private, which keeps chat apps out. Make it public under **Project configuration > General > Visitor access > Project visibility**.

Both settings are optional environment variables:

| Name | What it does |
| --- | --- |
| `ACCESS_CODE` | People also need this code to connect. Use it to keep the site, and your Netlify credits, to yourself. |
| `EXTRA_REDIRECT_HOSTS` | More chat apps that may sign in, by host name, separated by commas. |

## Work on it

You need Node 22 or newer.

```bash
npm install
```

```bash
npm test
```

```bash
npm run dev
```

The tests run the real functions with local storage and a stand-in for Google, so they need no key and cost nothing. `npm run dev` starts the whole site on your computer with Netlify's tools.

| Path | What's there |
| --- | --- |
| `netlify/functions` | The four entry points: `/mcp`, signing in, uploads, and the background worker |
| `netlify/edge-functions` | Serves stored files, so videos can be any size and you can skip through them |
| `src/tools` | One file per group of tools |
| `src/google`, `src/colab` | Talking to the Gemini API and to Colab |
| `src/viewer` | The player shown in the chat |
| `public` | The home page |

How a video gets made: the tool saves a job and starts the background worker, then returns. The worker sends the request to Google, waits, and stores the result. The player in the chat checks back every few seconds and shows the video when it's there. If a worker disappears, the next check starts a new one, which picks up the same request instead of paying for another.
