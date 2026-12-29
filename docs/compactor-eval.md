# Compactor evaluation

Checked 2026-10-12 to cut the compactor's cost, which had reached about $1.60 a day (Flash at reasoning high, ~184
calls a day). Rounds 1–2 below compared models on the old prompt. Round 3 changed the prompt as well.

**Result.** The compactor is now Flash without reasoning, with:

- `SCALE` as filler words;
- the stretch in `<stretch>` tags, with a rule that the line records only what the stretch says;
- 8 KB of context;
- one last try at high reasoning for a line still too long after 3 tries.

That writes as few false lines as Flash at high, for about a quarter of the cost. Claude Haiku 5.5 stays off: it is
cheap, but less faithful on every prompt. `COMPACTOR_MODEL` and `COMPACTOR_REASONING` (README, "Memory") switch the
model or reasoning without a code change.

## Round 4: what stands in for DeepSeek

Checked 2026-12-30, after DeepSeek's credit ran out and every turn waited on summaries that failed. `npm run eval:memory`:
20 made-up stretches (`evals/memory-samples.ts`), twice per model, through production's request and loop. Blind judges
then read the lines in two sittings, each over fresh letters: the first with Go's thinking Flash, the second with Helium.

| Compactor | Median | 9 in 10 within | $ per line | Lines with a false memory (of 40; serious ones in brackets) | Coverage (1–5) |
|---|---|---|---|---|---|
| **Mistral 5 Flash, low** | 2.5 s | 5.5 s | 0.0005 | 3 (1), 3 (1) | 4.4, 4.6 |
| Mistral 5 Flash, high | 4.1 s | 16.4 s | 0.0009 | not judged | |
| Flash on OpenCode Go, not thinking | 1.8 s | 5.4 s | 0.0003 | 8 (1), 10 (1) | 4.5, 4.5 |
| Flash on OpenCode Go | 6.2 s | 14.0 s | 0.0011 | 2 (0) | 4.9 |
| Flash "fast" on OpenCode Go | 4.7 s | 18.1 s | 0.0010* | not judged | |
| Gemini Helium, low | 3.0 s | 4.6 s | 0.0063 | 5 (2) | 4.6 |

\* At the plain one's price; Go doesn't list its own here.

- **The order is Mistral, Go's Flash without thinking, Helium.** Go's is the model and setting memory uses on DeepSeek itself. Helium is last for its price: 13 times Mistral's.
- **Go's Flash can be told not to think** (`thinking: disabled`), though pi-ai's catalog says it can't.
- **Every fact the fixed checks ask for was kept by every model,** and their three flags were false alarms (since fixed): the samples tell a broken model from a working one, not two good ones apart.
- **Small numbers.** One judge per line in a sitting, no second opinion on a flag, and shorter contexts (about 1 KB) than the live chat's 8 KB. Not comparable with the rounds below.
- **Not run:** DeepSeek's own API (no credit).

## Round 3: prompt, context and reasoning

- **Samples.** 53 stretches: round 1's 39 plus 6 long replies and 8 merges with the user's words.
- **Contexts after a rebuild.** Copies of the old `SCALE` example ("memory fresh from now", "Access fronts the Worker", …) were stripped from the contexts and merge sources, as a rebuild would leave them. "Graphite over navy" was kept: the user said it.
- **Both models on production code.** They ran through the Worker's providers and the 3-try loop. The new prompt is the shipped `compactRequest` and `renderBare`.
- **Prompt variants:**
  - V0: the old prompt;
  - V1: V0 with the filler `SCALE`;
  - V2: the new prompt (`<stretch>` tags, the stricter `<chat>` rule);
  - V3: V2 with an 8 KB context.
- **Judging.** Blind judges read packets of six candidates. A flagged flaw counted once two skeptics in turn confirmed it.
  - Each sample had two packets, with Flash V0 in both as an anchor. Its two judgments agreed on 51 of 53 samples.
  - Configs judged in both packets (Flash V0, Haiku medium V2) count a sample as false if either packet confirmed a flaw, which slightly inflates them.

| Compactor | Lines with a false memory (of 53) | Coverage (1–5) | $ per call* | $ a day | Rebuild (~1,250 calls) |
|---|---|---|---|---|---|
| Flash high, V0 (the old default) | 9 | 4.29 | 0.0108 | ~1.6–2.0 | ~13 |
| Flash high, V1 | 5 | 4.47 | 0.0085 | 1.57 | 11 |
| Flash high, V3 | 5 | 4.47 | 0.0126 | 2.31 | 16 |
| **Flash off, V3** | **5** | 3.72 | **0.0014** | **0.26 (+~0.1–0.2 last tries)** | **~2** |
| Haiku medium, V3 | 10 | 3.98 | 0.0016 | 0.29 | 2 |
| Haiku medium, V2 | 15 | 3.97 | 0.0024 | 0.44 | 3 |
| Haiku low, V3 | 16 | 3.40 | 0.0005 | 0.09 | 0.6 |
| Haiku medium, V1 | 21 | 3.23 | 0.0027 | 0.50 | 3.4 |
| Haiku medium, V0 | 24 | 3.44 | 0.0025 | 0.46 | 3.1 |

\* Per call, weighted 24% leaves and 76% merges, as in the live tree. A day is ~184 calls (0.95 per log message,
194 messages a day). DeepSeek's prefix cache depends on the order calls arrive in, which the harness doesn't reproduce,
so these are a few tenths of a cent off either way.

- **The filler `SCALE` mattered most.** It cut Flash's false lines from 9 to 5 on its own.
- **The shorter context barely changed Flash's cost.** Its input is cached; its cost is the reasoning, which rose with
  V3. The context is Haiku's lever.
- **Flash with reasoning off was as faithful as high** on V3, but kept less detail (coverage 3.7 against 4.5).
- **Flash off overshot the size limit.** 6 of 53 lines were still over 512 bytes after 3 tries, up to 1,014. A fourth
  try at high reasoning brought 5 of those 6 under the limit. It cost about $0.01 each.
- **Flash's `low` level saved nothing.** It still reasoned about 4,000 tokens a call, like high.

## Rounds 1–2: Haiku against Flash on the old prompt


## Method

- **Samples.** 39 real stretches from the live agent's log, run through the prompt the compactor sends in production
  (`COMPACT`, `SCALE`, and the 512-byte step):
  - 23 single messages: 8 echo, 5 tool, 8 talk, 2 user (every user message in the log over 512 bytes; shorter ones
    are kept word for word).
  - 16 merges of two lines, at spans 2 to 32.
- **Context.** Each sample came with the view as it stood before its stretch, cut to 32 KB, as the new view budget
  leaves it.
- **Haiku runs.** Haiku 5.5 ran at reasoning low, medium and high, through `claudeProvider()`, with the build loop's
  3 tries.
- **Flash run.** Flash ran at high, with one try per line. It went through the pi CLI, since the DeepSeek key is a
  Worker secret. That makes Flash look slightly cheaper than with retries, and 5 of its lines were judged over the
  limit as they stood.
- **Judging.** For each batch of samples, two judges (one reading for fidelity, one for usefulness) saw the three
  candidates in shuffled order, without the models' names. A line flagged as wrong counted only if two skeptics,
  each told to refute the flag, both confirmed it. The judging ran twice over freshly shuffled candidates: round 1
  with Flash and Haiku low and medium, round 2 with Flash and Haiku medium and high.

A line counts as a false memory if it does any of these:

- states something its stretch doesn't contain (often taken from `<chat>`, or copied from the `SCALE` example);
- tags something as the user's words that the user didn't write;
- invents a fact;
- makes progress look further along than it was.

## Results

| Compactor | Lines with a false memory (of 39) | Coverage (1–5) | Over 512 bytes | Cost of the 39 |
|---|---|---|---|---|
| Flash, high | 5 (round 1), 5 (round 2) | 4.5 / 4.3 | 5 (one try) | $0.31 |
| Haiku, low | 27 | 2.8 | 2 | $0.08 |
| Haiku, medium | 10 / 11 | 3.9 / 3.8 | 0 | $0.05 |
| Haiku, high | 16 | 3.5 | 0 | $0.12 |

- **Flash's flags were stable.** The same 5 Flash lines were flagged in both rounds, so the judging was consistent.
- **Haiku's failure was summarizing the context.** Asked to compress one tool result, it added the surrounding
  task's state: branch, test counts, "uncommitted". At low effort it often copied the `SCALE` example into the line
  wholesale, user tags included.
- **Effort didn't fix it.** High effort did worse than medium.
- **Both models copy `SCALE`.** The example's details ("memory fresh from now", "graphite over navy", the Access
  set-up) also appear in about one line in six of the live view, which Flash wrote. Those lines then sit in `<chat>`,
  where the next summaries pick them up again.

## Not tried

- **A different `SCALE` line.** One whose details can't pass for chat content, for example a ruler of filler words.
  It would need `POST /memory/rebuild` (one compactor pass over the log, about $10 at Flash's rate) to clear the
  lines already copied.
- **A compactor prompt tuned for Haiku.**
