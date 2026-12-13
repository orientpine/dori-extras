# Connecting Antigravity (agy)

With this, a Dori hands one finished job to Google Antigravity's CLI (`agy`) and gets the text answer back: polishing
Korean writing, a second opinion from another model family, a review of a diff or report, reading and summarizing a
long public document. agy runs as a whole subagent in headless (print) mode on your own Antigravity login; the Dori
never touches its token.

ZzangDori has used this since 2026-11-26 for polishing (polish-desk) and audits, by default on Gemini Neon
(`gemini-4-neon-high`, "네온"); `agy models` lists the other models your plan has (Hydrogen, Claude, GPT).

Nothing changes for a Dori that does not set it up: without agy, `dori-agy` prints `DORI_AGY_NOT_INSTALLED` with these
steps, sends nothing and exits 3, and the lane goes on without agy (the wrapper has already made the empty folder
`~/.gemini/dori-agy` for its lock).

## Terms: what is allowed

Google Antigravity Additional Terms of Service, section 6 (https://antigravity.google/terms):

> However, running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a
> third-party user interface (e.g., via agent client protocol), calling it as a tool or subagent from another harness,
> using the Antigravity CLI in headless mode, or configuring it through supported customization and extension
> mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—is
> permitted.

FAQ (https://antigravity.google/docs/faq):

> Yes, running the unmodified Antigravity CLI in headless mode (agy -p)—including calling it as a tool or subagent from
> another harness—is permitted under our Terms of Service.

`dori-agy` stays on the permitted side: it runs the unmodified `agy` binary in headless mode as a tool, one finished
task per call, and agy works it in its own loop. The same section forbids, and this setup never does:

- (a) taking the OAuth token agy keeps and using it in other software. `dori-agy` never reads it; only agy does.
- (b) modifying the agy runtime, or using agy as a raw model proxy for another agent loop: never plug agy in as omo's
  model or provider, and never feed agy's answers straight into the next agy call with no lane judgment between.
  (For a direct model connection Google points to a Gemini API key instead.)
- (c) sharing, pooling or reselling one person's plan across several users: each owner logs in with his own account
  on his own Dori, and only his work goes through it.

A violation suspends Antigravity access only (with an appeal path), not the Google account. Section 5 adds that what
you send (Interactions) may be used to improve Google's products and read by people unless you turn that off in the
settings; that is why `dori-agy` refuses personal and company material until a person allows it (below).

## Set up

1. Install agy as the Dori's own account (the official installer puts it in `~/.local/bin/agy`):

   ```sh
   curl -fsSL https://antigravity.google/cli | bash
   ```

2. Log in once with the token kept in agy's own file (`~/.gemini/antigravity-cli/`), not the desktop keyring. A GNOME
   keyring is locked after every reboot, and agy then cannot read its login and calls fail with "not logged in"
   (ZzangDori, 2026-12-03):

   ```sh
   AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy                  # opens the browser sign-in
   AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login      # on a host with no browser: open the printed link
                                                           # elsewhere and paste the code back
   ```

   `dori-agy` always runs agy with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. Never copy the token file to another account
   or machine (terms 6a).

3. Put `dori-agy` on the PATH and give the Dori's sessions the skill that says when and how to call it, in the skill
   folder `install.sh` uses (`~/.agents/skills`, or your `SKILLS_DIR`; `~/.dori/extras` is the Dori checkout; the links follow
   `dori update`):

   ```sh
   s="${SKILLS_DIR:-$HOME/.agents/skills}"; mkdir -p "$s" ~/.local/bin
   ln -sf ~/.dori/extras/skills/dori-mode/setups/agy/dori-agy ~/.local/bin/dori-agy
   ln -sfn ~/.dori/extras/skills/dori-mode/setups/agy/agy-subagent "$s/agy-subagent"
   ```

4. Check it with a public ping (one model call):

   ```sh
   f=$(mktemp); echo "Answer in one word: OK" > "$f"
   dori-agy -f "$f" --data public; echo "exit=$?"     # OK, then DORI_AGY_OK conversation=... on stderr, exit=0
   ```

`agy usage --json` shows the quota left (no model call). `bun` and `flock` must be on the PATH.

## Call

```sh
dori-agy -f <prompt file> --data public|personal|company [--task polish|review|summarize|translate|research|design|debug] [--weight light|normal|heavy] [--model <slug>] [--conversation <id>] [--timeout <s>] [--raw]
```

- `--task` and `--weight` pick the model for the job from the table under "Models by job"; `--model` always wins over
  them, and with neither agy uses its saved model, as before. The status line ends with the weight and the model sent
  (`weight=... model=...`, `model=default` when none; no weight when `--model` decides), and `calls.jsonl` records
  `task`, `weight` and `model`.

- The prompt comes from a file and goes to agy on stdin, never on the command line or in a log. The answer is on
  stdout; the last line on stderr is the status line (`DORI_AGY_OK conversation=... seconds=... tokens=... weight=... model=...`),
  after one `DORI_AGY_SKIP ...` line for each candidate of the table that was passed over (`DORI_AGY_QUOTA` only ever
  comes with exit 8).
- agy runs with a home of its own, `~/.gemini/dori-agy/home` (beside your login file), so it never reads your agy settings, rules, skills, custom agents,
  hooks, plugins or MCP servers in `~/.gemini` (saved settings would outrank plan mode, and rules and skill descriptions
  would go into every prompt). That home holds only a link to your login file
  (`~/.gemini/antigravity-cli/antigravity-oauth-token`), never a copy; when agy refreshes the login it saves a new file
  there, which `dori-agy` moves back over yours and links again. Conversations of `dori-agy`'s calls live in that home
  too, so `--conversation` continues only those.
- agy runs in plan mode in its sandbox, without `--dangerously-skip-permissions`, so it answers in text and asks for
  no approvals. Plan mode may still read files in its workspace, so agy always works in the tool's own empty folder
  (`<state>/work`); there is no option to point it at other files. A line asking for a text-only answer goes before the prompt; `--raw` leaves it out.
- One call at a time per account, whatever state folder a caller uses (a `flock` on `~/.gemini/dori-agy/lock` in the
  wrapper, which agy holds too; a second caller waits up to `DORI_AGY_LOCK_WAIT`, 900 s, then 75). The suspension and
  quota stops (`HALTED`, `QUOTA_STOP`) are the account's too, in `~/.gemini/dori-agy/`; `calls.jsonl`, `PRIVATE_OK` and
  the work folder stay in the state folder.
  Each call is cut at `--timeout`, at most `DORI_AGY_TIMEOUT_MAX` (1200 s), with everything agy started; so is a call whose
  `dori-agy` is stopped (SIGINT, SIGTERM, SIGHUP).
- No count cap: Google's own 5-hour and weekly quota is the limit.
- `calls.jsonl` in the state folder (`DORI_AGY_STATE`, default `~/.local/state/dori-agy`) keeps one line of numbers per
  call (time, status, seconds, tokens, sizes), never the prompt or the answer.

`--data` says whose material the prompt carries: `public` (public documents, your own code, diffs, reports, test text),
`personal` (the owner's or anyone else's personal material), `company` (company material). `personal` and `company`
are refused (exit 9, nothing sent) until the owner has decided the training-use setting (terms 5) and a person creates
`<state>/PRIVATE_OK`. Even as `public`, a prompt file under `private/`, named `*.private.*`, or holding a resident or
mobile number is refused, also when it is reached through a link or a relative path from inside `private/`.

| exit | line | what to do |
|---|---|---|
| 0 | `DORI_AGY_OK` | the answer is on stdout; check its claims against the files before relying on them |
| 2 | `DORI_AGY_USAGE` | fix the call |
| 3 | `DORI_AGY_NOT_INSTALLED` | no agy here: set it up as above, or go on without agy |
| 4 | `DORI_AGY_HALTED` | a suspension-style refusal: every later call stops until a person checks the account and removes `~/.gemini/dori-agy/HALTED` |
| 5 | `DORI_AGY_TIMEOUT` | split the job smaller; do not just resend it |
| 6 | `DORI_AGY_ERROR` | only the kind is printed (agy's own text may quote the prompt): `kind=auth` log in again as above, `kind=network` retry once, `kind=login` agy's refreshed login could not go back over yours (the line says where it is; a person moves it), `kind=capacity` (image) Google had no capacity for the image model: try once more later, `kind=out` (image) a picture could not go into `--out` (the line says where it still is), `kind=other` tell the lead |
| 7 | `DORI_AGY_EMPTY` | agy ended with no text (or, for an image, no picture); ask once more, as a text-only ask for text |
| 8 | `DORI_AGY_QUOTA` | Google says the quota is used up: no retry, tell the lead in one line; the stop names that model group (every group without `--model`, since agy then uses its saved model); a later call to a stopped group asks `agy usage` first and stays refused until it shows the quota back, while calls to other groups go on |
| 9 | `DORI_AGY_PRIVATE` | that material does not go to agy; tell the lead if the job needs it |
| 11 | `DORI_AGY_CONTEXT` | agy would put workspace rules into the prompt, unchecked beside it: `AGENTS.md`, `GEMINI.md` or `.agents/` in `<state>/work`, or in a folder above it up to the repository root when it is in one: move them away for dori-agy's calls |
| 75 | (busy) | another call on this account held the lock past `DORI_AGY_LOCK_WAIT` (900 s; at once with `0`): wait, or go on without agy |

## Images

```sh
dori-agy image -f <prompt file> --out <folder> --data public|personal|company [--aspect 1:1|2:3|3:2|3:4|4:3|4:5|5:4|9:16|16:9|21:9] [--transparent] [--ref <image>]... [--model <slug>] [--timeout <s>]
```

agy makes pictures with its built-in image subagent and `generate_image` tool; on a personal Google account that is
Nano Banana 3 (https://antigravity.google/blog/nano-banana-3/; agy names no image model to choose). The prompt file
describes the picture; `--aspect` and `--transparent` add a line each, and each `--ref` picture (PNG, JPEG or WebP) is
copied into the call's work folder as `ref-1.png`, `ref-2.jpg`, ... and named in the prompt. On stdout comes one line per
picture moved into `--out` (created when missing; a name already there is never overwritten, the new one gets `-2`, `-3`):

```
DORI_AGY_IMAGE /abs/out/poster_1796818982213.jpg sha256=... bytes=316178 format=jpeg size=1152x864 alpha=no
```

then `DORI_AGY_OK images=N conversation=... seconds=...` on stderr. Everything else is the text call's: the account lock,
the `HALTED` and `QUOTA_STOP` stops, `--data` and the `private/` checks (references too), `--timeout`, agy's own home and
`calls.jsonl` (with `image`, `images`, `aspect`, `transparent` and `refs`). `--task`, `--weight`, `--conversation` and
`--raw` are for text only, and `--out`, `--aspect`, `--transparent` and `--ref` for images only.

What agy may do in an image call: it runs in `accept-edits` mode (plan mode refuses the image subagent) in its sandbox,
in a fresh empty work folder of its own that holds only the reference copies and is removed when the call ends, with
`--settings` deny rules for this session only (`command(*)`, `read_url(*)`, `execute_url(*)`, `download_url(*)`, `mcp(*)`):
no command, web page, download or MCP tool, and any file outside the work folder is an ask, which headless mode denies.
The pictures are taken from where `generate_image` saves them, the top of the conversation's artifact folder in agy's
home (`~/.gemini/dori-agy/home/.gemini/antigravity-cli/brain/<conversation>/`) or of its image subagent's, and from the
work folder; nothing else is moved.

Measured on 2026-12-09 with agy 1.5.27: a call took 75 to 90 s and about one point of the Gemini five-hour quota, like a
Neon call. Pictures came back as JPEG (1152x864 at 4:3, 1344x756 at 16:9), and with `--transparent` as a 1024x1024 RGBA
PNG with a clean cut-out. agy may make more than one picture (it once added a second version unasked): every one is
moved and listed. `--transparent` is a request in the prompt, not a guarantee: a picture with no alpha channel still
succeeds and says `DORI_AGY_NO_ALPHA <path>` on stderr.
Google's capacity for the image model can run out for minutes (`HTTP 503 No capacity available for model
gemini-nano-banana-3`): that is `kind=capacity`, not a quota stop.

Generated pictures fall under the Google Terms of Service (https://policies.google.com/terms, "Your content"): "Some of our
services allow you to generate original content. Google won't claim ownership over that content." Section 5 of the
Antigravity terms (prompts and references are Interactions) applies to them as to text.

## Models by job

`--task` names the job and `--weight` how heavy it is. Without `--weight`, a prompt file of at most 600 characters is
`light` and anything longer `normal`; `heavy` is only ever asked for. The call goes to the first candidate of its cell
whose quota group is not stopped (a quota answer itself is never retried: the call that got it ends with exit 8, and the
next call moves on). Carbon also goes out only while `agy usage` shows at least 40% of the Gemini five-hour quota left
(`DORI_AGY_CARBON_FLOOR`; the weekly quota is not checked, and a Carbon named with `--model` is not held back); otherwise the call says `DORI_AGY_SKIP ...` on stderr and
takes the next candidate. Every cell
ends with Sonnet, from the other quota group on purpose: Neon, Hydrogen and Carbon share one Gemini quota, so a used-up
Gemini quota stops all three.

| `--task` | for | `light` | `normal` | `heavy` |
|---|---|---|---|---|
| `polish` | Korean documents, mail and notices before they go out | Hydrogen | Neon | Neon |
| `review` | a diff, code or a report | Hydrogen | Neon | Neon |
| `summarize` | reading and summarizing a public document | Hydrogen | Neon | Neon |
| `translate` | Korean to English and back | Hydrogen | Neon | Neon |
| `research` | short factual questions to check | Hydrogen | Neon | Neon |
| `design` | a system or architecture design | Neon | Neon xhigh | Carbon, then Neon xhigh |
| `debug` | finding the causes of a hard bug | Neon | Neon xhigh | Carbon, then Neon xhigh |

Hydrogen is `gemini-4-hydrogen-high`, Neon `gemini-4-neon-high`, Neon xhigh `gemini-4-neon-xhigh`, Carbon
`gemini-4-carbon-high`; the last candidate everywhere is `claude-sonnet-5-5-high`. Give `--weight normal` for short text
that goes to the owner or outside, `--weight light` for a long but routine job, `--weight heavy` only for a design or a
bug that Neon xhigh did not settle.

The table comes from two comparisons on 2026-12-09 (made-up or public inputs, serial calls). In the first (8 jobs, five
models) Neon had the best or tied-best score in every kind; Hydrogen was 1 to 3 points behind on the longer jobs, Carbon no
better than Hydrogen at five to ten times the time, and of the Claude group Sonnet scored at or above Opus at less than
half its quota. In the second, on six short jobs Hydrogen and Neon tied (every number and name kept, both planted bugs of
a small diff found); on a hard debugging job, a design and a long reasoning puzzle Neon, Neon xhigh and Carbon were all
right (four of four planted causes, every puzzle answer), Neon xhigh and Carbon covered more of the design, and per call
Carbon took about five points of the Gemini five-hour quota where Neon and Neon xhigh took one, at two to three times the
time.

## Second review before a merge (agy-review)

The owner asked for agy as a second reviewer beside `dori review` (1580241675505115208, 2026-12-09: "Agy도 함께 검토로
쓰게 해줘"). The review harness stays as it is; a lane runs `agy-review.ts` in a gated repo after `dori review` and before it asks
the lead for the merge:

```bash
bun skills/dori-mode/setups/agy/agy-review.ts <owner/repo>#<N>; echo "exit=$?"
```

- It sends the PR's diff with the prompt `dori review` gives its reviewer (`reviewPrompt` in scripts/src/merge-gate.ts) to
  `dori-agy --task review`. agy cannot open the checkout, so it judges from the diff.
- `--weight` by diff size for the `review` row above: at most 40 changed lines is `light` (Hydrogen), more is `normal` (Neon).
- `--data` by a conservative rule: `personal` when a path in a file header (quoted or with spaces too) is under
  `private/`, `people/`, `personal/`, `contacts/` or `family/` or named `*.private.*`, or any line of the diff (context
  included) or the PR title holds a resident or foreign registration number or a mobile number, or an added line holds a
  mail address (not noreply, example or localhost, not an scp-style `git@host:path`, not a `pkg@1.2.3` spec); lockfiles'
  lines are not read; `company` when a header path has the word company, corp, confidential, vault, iris, mis or portal
  in it (`vault_read/`, `mis-status.ts`), or the text is marked confidential (`대외비`, `사내 한정`, `기밀`). Personal wins when
  both hit.
- Bounded: agy is cut at 600 s (`--timeout`), the account lock is waited for at most 300 s (`DORI_AGY_LOCK_WAIT`), and
  the call is killed a minute after both.
- agy's answer is printed, then one last line:
  `AGY_REVIEW <pr> head=<sha> verdict=CLEAR|BLOCK conversation=<id> model=<m> review=<CLEAR|BLOCK|none> receipt=<upstream|fork|none> combined=<CLEAR|BLOCK|none> weight=<w> data=<d>`.
  `review=` is the `dori review` receipt at that head, read from either review harness, upstream first:
  - upstream dori-superagent (`src/store.ts` `receiptPath`; the receipt this host's `dori merge` reads, `src/gate.ts`):
    `$DORI_HOME/receipts/<owner>__<repo>_<N>@<sha>.json` (`~/.dori-up` when `DORI_HOME` is unset), named with the PR id
    as the review was asked, so it is matched without regard to case;
  - this fork (`scripts/src/merge-gate.ts` `receiptPath`/`readReceipt`):
    `<stateDir>/receipts/<owner>__<repo lowercased>_<N>@<sha>.review.json`, `stateDir` resolved as the `dori` CLI does
    (instance, `dori.env`, `config.json`, `DORI_STATE_DIR`).
  `combined=` is BLOCK when either says BLOCK.
- A diff over the 64 KB that `reviewPrompt` keeps is not sent: agy would see part of it, so the line says
  `verdict=not-reviewed reason="agy 못 봄: diff over 64 KB"` and the receipt decides.
- When agy cannot review (not installed, quota, timeout, busy, error, refused material, no VERDICT line, the diff
  cannot be read), the line says
  `verdict=not-reviewed reason="agy 못 봄: <why> (exit N, DORI_AGY_...)"` and `combined=` is the review's verdict alone.
  Only the exit code and dori-agy's status token are shown, never agy's stderr text or the prompt.
- Exit 0 combined CLEAR, 1 BLOCK, 3 no combined verdict (no `dori review` receipt at this head yet), 2 usage.

The lane puts the last line in its report; on `combined=BLOCK` it fixes the findings and asks for no merge. The lead runs
`dori merge` only after a line with `combined=CLEAR` at the PR's current head.

## Limits

`dori-agy` keeps a prompt from carrying what it should not, and keeps agy from taking more than the prompt: it checks
the prompt file, gives agy a home with none of your customizations and refuses workspace rules agy would add to the
prompt, and runs agy in plan mode (an image call: `accept-edits` with every command, web and MCP tool denied), in its
sandbox, in an empty folder. It trusts agy itself to keep to its documented permissions and
discovery: an agy release that reads more than its documentation says, or Google's handling of what is sent, is
outside what this tool can check. Keeping agy apart rests on agy taking its folders from `HOME` (checked with agy 1.5.25 on 2026-12-08: with that home,
it opened nothing in the real `~/.gemini`); agy 1.5.25 has no other setting that moves them.

## Remove

`rm ~/.local/bin/dori-agy "${SKILLS_DIR:-$HOME/.agents/skills}/agy-subagent"`; agy itself is `~/.local/bin/agy` and its login
`~/.gemini/antigravity-cli/`.
