# Compactor evaluation: Claude Haiku 5.5 against DeepSeek Flash

Checked 2026-10-12, before considering a switch of memory's compactor to Haiku to cut its cost. Result: Flash stays.
Haiku cost a third to a sixth as much, but more of its lines would have given the agent false memories, at every
effort level. `COMPACTOR_MODEL` and `COMPACTOR_REASONING` (README, "Memory") switch it without a code change.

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
