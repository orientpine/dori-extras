---
name: agy-subagent
description: "Hands one self-contained job to Antigravity (agy: Gemini Neon/Hydrogen/Carbon, or Claude/GPT through the owner's Antigravity plan) as a subagent from inside a dori lane, via dori-agy, and gets its text answer back. Use for polishing Korean writing, a second opinion from another model family, a review of a diff or report, or reading, summarizing or translating a long public document; with `dori-agy image`, for an icon (transparent PNG), an illustration or a picture with exact text from Nano Banana 3. Only on a Dori where agy is set up (skills/dori-mode/setups/agy/README.md)."
---

# agy-subagent

agy runs as a whole subagent: it gets one finished task, works it in its own loop, and hands back text.
Terms basis: Antigravity Additional Terms 6 permits "calling it as a tool or subagent from another harness" and
headless mode (skills/dori-mode/setups/agy/README.md, "Terms").

It works only where agy is installed and logged in on this account. Elsewhere `dori-agy` prints
`DORI_AGY_NOT_INSTALLED` (exit 3): go on without agy, or ask a Dori that has it through #dori-pair.

## Call

```bash
f=$(mktemp); printf '%s' "<the whole task, self-contained>" > "$f"
dori-agy -f "$f" --data public --task polish|review|summarize|translate|research|design|debug [--weight light|normal|heavy] [--timeout 1200]; echo "exit=$?"
```

- The answer is on stdout; one status line (`DORI_AGY_OK conversation=... seconds=... tokens=... weight=... model=...`) is on stderr.
- `--task` and `--weight` pick the model for the job (table: setups/agy/README.md, "Models by job"), and the next one
  when a quota is used up. Give `--task` on every call. Without `--weight` a prompt of at most 600 characters is light
  and a longer one normal. Say `--weight normal` for short text that goes to the owner or outside, `--weight light` for
  a long but routine job, and `--weight heavy` (Carbon: minutes per call, five times Neon's quota) only for a `design` or
  `debug` job that Neon xhigh did not settle. `--model <slug>` only to override the table.
- `--data` is required and states whose material the prompt carries:
  - `public`: public documents, our own code, diffs, reports and test text.
  - `personal`: the owner's, his family's, or another person's personal material.
  - `company`: company material.
  `personal` and `company` are refused (exit 9) until the owner decides the Interactions training-use setting
  (terms 5). Do not relabel such material as `public` to get it through. Files under `private/`, `*.private.*`,
  and text with a resident or mobile number are refused even when labeled `public`.
- One call at a time per account (flock in the wrapper); a second caller waits up to 900 s. Calls take 30 to 600 s.
- The prompt goes in whole: agy does not see this session. By default a guard line asks for a text-only answer.
  `--raw` drops it.

## Images

```bash
f=$(mktemp); printf '%s' "<the picture, self-contained: subject, style, colours, exact text in quotes>" > "$f"
dori-agy image -f "$f" --out <folder> --data public [--aspect 16:9|1:1|4:3|...] [--transparent] [--ref <image>]...; echo "exit=$?"
```

- stdout has one line per picture moved into `--out`: `DORI_AGY_IMAGE <path> sha256=... bytes=... format=png|jpeg|webp
  size=WxH alpha=yes|no`. agy may make more than one; check each by eye before using it.
- `--transparent` asks for an alpha background (it came back as a 1024x1024 RGBA PNG); `DORI_AGY_NO_ALPHA` on stderr
  says a picture has none. Without it pictures are JPEG. A call takes 75 to 90 s and about one point of the Gemini
  five-hour quota.
- `--data` works as for text: an image of the owner's, his family's or company material (in the prompt or a `--ref`
  picture) is `personal` or `company`, refused (exit 9) until a person opens the training-setting gate (`PRIVATE_OK`).
  `--ref` pictures go to agy too, so the `private/` rules hold for them.
- In an image call agy can run no command and open no web page or MCP tool; it sees only its empty work folder.

## Exit codes

| exit | meaning | do |
|---|---|---|
| 0 | answer on stdout | use it; check its claims against the files before relying on them |
| 2 | usage | fix the call |
| 3 | DORI_AGY_NOT_INSTALLED: no agy on this account | go on without agy; setting it up is the owner's call (setups/agy/README.md) |
| 4 | HALTED: suspension-style refusal | stop all agy use, tell the lead; a person must check the account |
| 5 | timeout | split the task smaller; do not just resend it |
| 6 | agy error, by kind only | `kind=auth`: tell the lead agy needs a new login; `kind=network`: one retry at most; `kind=capacity` (image): Google had no capacity for the image model, one retry later at most; `kind=out` (image): the picture stays where the line says, fix `--out`; `kind=other`: tell the lead |
| 7 | empty answer (image: no picture) | rephrase once (as a text-only ask for text) |
| 8 | DORI_AGY_QUOTA: Google says the quota is used up | **no retry**. Send the lead one line with the stderr line and carry on without agy. Later calls stay refused until `agy usage` shows the quota back (every group when no `--model` is given). |
| 9 | DORI_AGY_PRIVATE | do not send that material; tell the lead if the task needs it |
| 11 | DORI_AGY_CONTEXT: agy would load workspace rules beside the prompt | tell the lead; only a person moves them |
| 75 | busy: another call held the account lock past DORI_AGY_LOCK_WAIT (900 s, or at once with 0) | wait or go on without agy |

There is no daily count cap: Google's own 5-hour and weekly quota is the limit.

Before asking for a merge in a gated repo, run `bun skills/dori-mode/setups/agy/agy-review.ts <owner/repo>#<N>` after
`dori review` and put its last `AGY_REVIEW` line in the report (README.md, "Second review before a merge").

## Never

- Use agy as omo's model/provider, or relay omo's system prompt, tools or turns through it: that is a "raw model
  proxy for an external agent loop" (terms 6b). Each call is one finished task.
- Loop it unattended (an agy answer feeding the next agy call with no lane judgment in between).
- Process work for anyone other than the owner through it (terms 6c), or copy the agy token anywhere (6a).
- Change the agy binary, its runtime, or dori-agy's guards (HALTED, QUOTA_STOP, PRIVATE_OK) from a lane.
  Only a person creates `~/.local/state/dori-agy/PRIVATE_OK`, after the owner's training-setting decision.
