# Web and image tools

## Web search and reading

Two tools run in the Worker itself, so they work whether the Mac is awake or not, and never touch your files:

- `web_search`: Cloudflare's [Web Search API](https://developers.cloudflare.com/web-search/) through AI Gateway (gateway `AI_GATEWAY`, default `default`; billed to AI Gateway credits). With a `BRAVE_API_KEY` secret it uses Brave Search instead. When that search fails and `DEEPSEEK_API_KEY` is set, it falls back to DeepSeek's [Search API](https://api-docs.deepseek.com/guides/search/) ($0.75 per 1,000 searches that return results, 5 a second; queries over 128 characters are cut at a word); with no other search configured, DeepSeek is the search.
- `web_fetch`: renders a page to Markdown with Browser Run, trying [Kitesurf](https://blog.cloudflare.com/kitesurf/) first and Chromium when Kitesurf can't (bot challenges, heavy pages); without a browser it falls back to a plain fetch. Long pages come in 40,000-character parts.

Results are wrapped as untrusted web content: the model is told that instructions inside a page are not the user's.


## Interactive browser

For pages `web_fetch` can't handle (forms, buttons, pages behind clicks), the agent's `browser` tool drives one tab in a Browser Run session over its DevTools socket: `open` a URL, `look` (the page's visible interactive elements, numbered, plus its text, framed as untrusted), `click` or `type` into element n, `scroll`, `screenshot`, `close`. Following a link runs at once; clicking anything else and typing wait for your approval. It never types into a password field: `watch` gives you a live-view link to log in or solve a CAPTCHA yourself, then the agent carries on. The session stays alive 10 minutes between steps. Offered only while approvals are on.

The agent's `screenshot` tool opens a page on the run's machine, usually its own dev server on `localhost`. In the cloud workspace, which has no browser, Browser Run takes it (`src/browser/shot.ts`): Kitesurf first, Chromium when it can't, and web pages only. Headless Chromium opens the page at the width asked for (set through DevTools, so phone widths lay out as on a phone), waits for it to load and settle, and the picture goes back to the model. `full_page` takes the whole page instead of the viewport: it is scrolled through first (so what loads or appears on scroll is there), then comes as parts 1600 px tall at most, eight at most. `save_to` also writes the picture as a `.png` under `/tmp`, `~/workspace` or `~/cloud`, through the machine's file access, replacing a file already there and saying so (a whole page as `<name>-1.png`, `<name>-2.png`…), which is how the agent shows a screenshot to you: it embeds the kept file in its reply. It also opens `file://` pages under `/tmp`, `~/workspace` and `~/cloud`. A companion `view_image` tool shows the agent a png, jpg, gif or webp file from those folders (the `read` tool refuses images). Neither needs approval; they're reads. If a sandbox keeps the browser from starting, the message says first that screenshots can't be taken on that machine and retrying won't help. On the cloud machine it uses the image's Chromium. On the Mac it uses only the runner's own headless browser, if you chose it when setting up the runner (or later with `./runner/install.sh --browser`; see [Runner](runner.md)), never another one it finds, so `--no-browser` means no screenshots (and Chrome in `/Applications` can't load inside the runner's sandbox anyway). Without it, the tool fails at once and tells the agent that screenshots aren't set up on the Mac and to tell you how to turn them on, rather than retrying or working around it; the browser's own error follows. Either way it uses a throwaway profile, so your own Chrome is never touched.

The `watch_video` tool lets the agent watch a video file (mp4, mov, m4v, webm, mkv, avi, ogv or an animated gif) in the same folders. Models take pictures and text, not video, so ffmpeg on the machine takes still frames spread evenly over it (12, or up to 24), each given with its time, and the speech is written down with Workers AI Whisper, which means the sound of the part watched is sent to Workers AI, as voice notes are. `start` and `end` watch a part more closely; one call listens to at most 10 minutes. The agent sees moments, not motion, and hears no music or other sounds. It opens files, not links, so a YouTube address doesn't work. The cloud machine has ffmpeg; a Mac needs its own (`brew install ffmpeg`), and without it the tool says so. It needs no approval.

## Images

The agent's `generate_image` tool draws a picture from a prompt and saves it to your files (R2, like `share_file`), so it shows in the chat and on the Artifacts page. It runs in the Worker, so it works while the Mac is asleep. The relayed ChatGPT-subscription models can't make images themselves: pi sends them only function tools, never OpenAI's hosted `image_generation` tool, and OpenAI doesn't offer image generation through "Sign in with ChatGPT".

Models are tried in this order, and a failure moves on to the next. The agent can also name one, e.g. `lucid-origin` for text in the image.

| Model | Needs | ~$/image |
|---|---|---|
| `gpt-image`: OpenAI GPT Image 2.5 Flare | `IMAGES_OPENAI_API_KEY` (default) or `OPENAI_API_KEY` (on-demand) | 0.05 |
| `nano-banana`: Google Nano Banana 3 (paid tier, SynthID-marked) | `IMAGES_GEMINI_API_KEY` (default) or `GEMINI_API_KEY` (on-demand) | 0.03 |
| `flux-3`: FLUX 3 Image via OpenRouter | `IMAGES_OPENROUTER_API_KEY` secret | 0.05 |
| `flux-2-klein-4b`, `flux-1-schnell`, `flux-2-klein-9b`, `lucid-origin` (Workers AI) | nothing (the AI binding) | 0.001, <0.001, 0.015, 0.03 |

Without any `IMAGES_*` key, default calls use FLUX.2 [klein] 4B on Workers AI, billed in neurons (10,000 a day free, about 95 pictures). Setting an `IMAGES_*` secret puts its model ahead of Workers AI's in the default order (`npx wrangler secret put IMAGES_OPENAI_API_KEY`). Setting only a chat key (`OPENAI_API_KEY` or `GEMINI_API_KEY`) makes `gpt-image` or `nano-banana` available on-demand when `model` is named, without billing paid images on default calls or breaking free-tier Gemini keys. To promote any available model to default without duplicating a secret, set the `IMAGES_DEFAULT_MODEL` var (e.g. `nano-banana`); to hide models completely, set `IMAGES_DISABLED` to a comma-separated list of model ids (e.g. `nano-banana,gpt-image`). Dedicated agents on Gemini or GPT models also have a per-agent toggle in Agent Settings (`imageGen`): unset inherits the deployment's image list, on promotes `nano-banana` / `gpt-image` to that agent's default image model, and off disables `nano-banana` / `gpt-image` for that agent.
