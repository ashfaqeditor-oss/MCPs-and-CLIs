# AI Pro Studio

A connector (remote MCP server) that brings Google's video and image models into Claude and other chat apps. Ask for a video or a picture, and it appears in the conversation, in a player you can use right there. You don't have to open Flow.

You connect with your Google account, so there is no API key to copy. It runs on Netlify's free plan.

This is an independent project. It isn't made or endorsed by Google.

## What it can do

| Ask for | Tools | Made with |
| --- | --- | --- |
| Video with sound: from words, a first and last frame, or references. Edit and extend it | `generate_video`, `edit_video` | Gemini Omni |
| Images: new, edited, from references, upscaled to 8K | `generate_image`, `upscale_image` | Nano Banana |
| Your library, uploads and account | `list_generations`, `get_generation`, `delete_generation`, `upload_media`, `account` | This server |

Results can feed each other: make an image, turn it into a video, then extend the video.

## Host your own

Each site has one owner, because Google charges everything made there to the owner's Google project. Only the owner's Google account can connect.

1. Fork this repository and [import it in Netlify](https://app.netlify.com/start). Set the base directory to `aipro-studio-mcp`.
2. Add an environment variable called `SETUP_CODE`. Its value is a long random text that only you know. Then deploy.
3. New Netlify projects can start private, which keeps chat apps out. Make it public under **Project configuration > General > Visitor access > Project visibility**.
4. Open `https://your-site.netlify.app/setup?code=` followed by your setup code. The page takes you through registering the site with Google. It's free and takes about five minutes.

The setup link works once. To set up the site again, save a new `SETUP_CODE` and deploy.

Google says that it hasn't verified the app when you sign in. That's normal, because the app is your own.

| Environment variable | What it does |
| --- | --- |
| `SETUP_CODE` | Opens the setup page, once. |
| `EXTRA_REDIRECT_HOSTS` | Optional. More chat apps that may sign in, by host name, separated by commas. |

## Connect

Your link is the address of your site followed by `/mcp`, for example `https://your-site.netlify.app/mcp`. The home page of the site shows it with a copy button.

**Claude on the web, desktop or phone**

1. Open [Connectors](https://claude.ai/customize/connectors), choose **Add**, then **Add custom connector**.
2. Paste the link, choose **Continue**, then **Add**.
3. Choose **Connect**, then **Continue with Google**.

**Claude Code**

```bash
claude mcp add --transport http aipro-studio https://your-site.netlify.app/mcp
```

Then type `/mcp` and sign in.

ChatGPT, Cursor and VS Code can connect with the same link.

## What it costs

Google charges what you make to your Google project, which needs billing turned on.

| | Price in January 2027 |
| --- | --- |
| Video, per second | $0.02 at 360p, $0.07 at 720p, $0.10 at 1080p, $0.21 at 4K |
| Image | $0.03 at 1K, $0.05 at 2K, $0.11 at 4K, $0.34 at 8K |

See [Google's current prices](https://ai.google.dev/gemini-api/docs/pricing) and [your spending](https://aistudio.google.com/spend). Netlify counts compute, traffic and deploys against the plan of the site's owner.

**With Google AI Pro**, your plan [includes $10 a month](https://ai.google.dev/gemini-api/docs/google-ai-plans) for this. In [Google AI Studio](https://aistudio.google.com/), choose **Claim monthly credits**, pick the project you set the site up with, and set up billing. The first time, Google usually wants a $5 deposit.

The credits inside Flow are separate. Google offers no public way to use them outside Flow, so this server reaches the same families of models through the Gemini API.

## Your Google account and your files

- You sign in on Google's own page. This site never sees your password.
- Your Google sign-in is stored encrypted inside the chat app's connection. The server doesn't keep a copy.
- The site asks Google for the permission that [Google's own sample](https://ai.google.dev/gemini-api/docs/oauth) for the Gemini API uses. If Google wants a broader one, the setup page says so first.
- To end the access, remove the app in [your Google account](https://myaccount.google.com/connections).
- Files have addresses that can't be guessed, but anyone who has one can open it.
- `delete_generation` removes an item and its files for good.
- Only known chat apps can receive a sign-in, so a stranger can't register an app of their own and collect them.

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

The tests run the real functions with local storage and a stand-in for Google, so they need no Google account and cost nothing. `npm run dev` starts the whole site on your computer with Netlify's tools.

| Path | What's there |
| --- | --- |
| `netlify/functions` | The four entry points: `/mcp`, signing in, uploads, and the background worker |
| `netlify/edge-functions` | Serves stored files, so videos can be any size and you can skip through them |
| `src/sign-in` | The setup page, the connect page, and the trip to Google and back |
| `src/tools` | One file per group of tools |
| `src/google` | Talking to the Gemini API |
| `src/viewer` | The player shown in the chat |
| `public` | The home page |

How a video gets made: the tool saves a job and starts the background worker, then returns. The worker sends the request to Google, waits, and stores the result. The player in the chat checks back every few seconds and shows the video when it's there. If a worker disappears, the next check starts a new one, which picks up the same request instead of paying for another.
