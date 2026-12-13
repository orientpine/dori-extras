# Operating lessons

Things that went wrong, or nearly did, while running a Dori every day, and what to do instead. Each one names the behavior of the scripts that causes it, so you can check it still holds.

## 1. A done claim closes the lane: do not give it more work afterwards

When a lane runs `dori claim-done`, `dori watch` waits out the close window (`closeAfterMin`, 5 minutes by default), reads every `Done =` signal back, and when they all hold it closes the lane: the thread is marked done, the aoe session or herdr tab is closed, and the lane's worktrees are removed. An instruction you send the lane after its claim is lost with the session, and the follow-up has to start as a new lane.

If you want the lane to do one more thing after it claimed:

- run `dori object-done <key> --reason "<the extra item>"` first, inside the window. The lane goes back to not-done and gets `[LEAD] not done: ...` in its pane; send the extra instruction after that, and it claims again when finished;
- or, when you launch it, give the lane a `Done =` signal that already checks the extra item, so a claim made before it is ready is turned into not-done instead of closing.

## 2. Pausing a lane that waits on the owner

`dori freshness` nudges every lane whose status is `working` and has been silent too long, and then tells the lead. For a lane that is deliberately waiting on an owner decision, that repeats a ping nobody can act on.

Pause it instead: `dori pause <key> "waiting on the owner's decision about X"`. The lane's status becomes `paused` and the reason goes into its history; with aoe the omo goal of its session is paused first, so it starts no turn on its own (exit 3, `PAUSE_UNVERIFIED`: not confirmed, the lane is unchanged; look at the pane and pause again). From then on freshness neither nudges nor posts for it, `dori dead-panes` skips its pane, and a done claim it makes is announced (`LANE_DONE_CLAIMED_PAUSED`) but does not close it on a timer. When the owner answers, `dori resume <key>` puts back the status it had (working or not-done) and restarts its silence clock. Don't edit the registry file by hand for this any more.

## 3. A new lane thread starts with what it is for

A thread that only shows the lane's title and nothing else looks abandoned to the owner, especially when the lane reports only to the Dori's own pane. When you open a lane's thread, make its first post say in a line or two what the lane is doing and why. Post the lane's important reports (milestones, blockers, the done result) in that thread too, not only in your pane.

## 4. Replacing a question card that was never answered

If a card becomes moot before the owner taps it (you asked a better question, or the lane decided itself), run `dori resolve <qid>`. Besides forgetting the question, it returns the card's thread from waiting (⏸️) to working (🔄) when no other card in that thread is still open. Without it the thread keeps showing that it waits on the owner.

## 5. Two Dori bots in one channel: no eyes on the other bot

The eyes reaction promises "I read this and will answer". When two Doris share a pair channel (`DORI_DISCORD_PAIR_CHANNEL`, `DORI_DISCORD_PAIR_BOT`), the other Dori's posts arrive as `pair-bot` rows: information, not requests. The listener puts no eyes on them, because an eyes reaction that is never followed by an answer only confuses the people reading the channel. The owner's own messages in the pair channel still get eyes.

With six Doris in one pair channel, every owner message there gets six eyes, and usually only one or two Doris answer it. When the rest stay on, the owner can no longer tell who took the message (owner 2026-11-03 09:58 KST: "짱돌아 이런 식으로 각돌이들이 내 글을 읽고 자기 글 아니라고 응답 안 하면 눈 바로 지우도록 해."). Two things take them off. First, a lead that reads the message, decides it is not its own and will not answer runs `dori eyes off <id>`; the row's `note` tells it to. Second, with `discord.callNames` set, the listener removes its own eyes as soon as another Dori replies to that message or links it, unless the owner called this Dori there: one of its names, a mention of its bot or role, or a reply to its post. A Dori that was called keeps its eyes until its own answer.

## 6. Applying an update to the scripts

`dori` runs the code of its clone (`~/.dori/extras`) directly. After a change is merged upstream:

```sh
git -C ~/.dori/extras pull --ff-only
```

One-shot commands (`dori ask`, `dori launch`, `dori send`, ...) use the new code at once. Long-running processes keep the code they started with until restarted. Configure `update.services` with their source prefixes, logs and ready patterns, then baseline `dori update` before the next pull. After a pull:

```sh
dori update
```

`dori update` replaces the manual restarts and ready-line checks, logs new unset config keys, and tells the lead what changed. The `dori-update.path` user unit runs it automatically when the clone's checked-out branch ref changes; see the setup's "Auto-apply updates" step. `dori update --pull` combines the pull and apply; the path unit's run it sets off waits for it and logs one `UPDATE_SKIP` line, so services restart and the lead is told once per commit. A rejected pull logs and alerts `UPDATE_FAIL` rather than silently leaving stale code running. The unit also fires when a lane switches branches or checks out an old commit in the clone; `dori update` then logs one `UPDATE_SKIPPED off-main` or `UPDATE_SKIPPED behind` line and leaves the services on what they run, because it applies only `update.branch` (default `main`) and never goes back to older code. Lanes still work on the fork in a `git worktree`, not by switching branches in `~/.dori/extras`.

## 7. Replacing a listener: shadow first

To swap one inbound listener for another, run the new one as a shadow that writes only to its own inbox file and never to the messenger, compare the two inboxes id by id in a written table, then switch in one command that stops the old one before starting the new one, so the two never receive live at the same time, and keep the one-line rollback ready. The full procedure with the checks is in [`../setups/discord-aoe/README.md`](../setups/discord-aoe/README.md#switching-an-existing-listener-over).

## 8. What goes to the owner is in plain words

A lane's `[REPORT]` is a note for the lead: abbreviations, numbered items, an English head, written for someone who knows the plan. Posted as it is in the owner's thread it reads like an office memo, and the owner asked why it was written like that. Anything a script posts to the owner on its own must be in plain words, in the owner's language, and short.

- `dori freshness` posts nothing in the owner's thread on its own. The status line it used to post there after `postAfterMin` ("진행 중이야 — 마지막 보고는 21분 전.") counted from the lane's last report, blind to what the lead had written since, and told the owner nothing: "이거 뭐야? 시간도 안맞고 말이야 도움도 안돼" (2026-11-04). When the owner needs to know where the lane stands, tell him in one plain line.
- A close (`dori close` and the automatic one in `dori watch`) posts nothing in the owner's thread; it only marks the thread done (owner Q749, 2026-12-05: "빼기: 닫을 때 글 안 올리고, 알릴 게 있으면 레인이나 리드가 직접"). What the owner should know, the lane or the lead posts there itself, once. Before that a close posted the lane's `claim-done --summary` (owner Q740, 2026-12-04), which had replaced a fixed `doneText` ("done, I'll sum up what changed for you"): the lead's follow-up never came, and the owner asked "왜 안알려주고 닫아?" (2026-10-19). Never post words that promise a later summary.

## 9. Stuck on one metric: branch the explanations, do not repeat the patch

An RL lane (E7) training an excavator to dump soil into a bank kept failing on one metric: the policy picked up a load and stood still instead of dumping. The lead re-instructed it with reward patches, one after another: a dump credit, then a small reward for dumping waste in the spoil band. Each patch had a plausible story and none moved the metric. What found the cause was a forced four-way diagnosis: four competing explanations (the reward is too weak; exploration has collapsed; the critic undervalues the states after a dump; the geometry of the target makes dumping unreachable), each with one cheap test that only that explanation predicts. The exploration test answered first: the swing action's sigma had collapsed to 0.0068, so the policy could no longer try the swing that leads to a dump. Reward patches could never have fixed that.

What the scripts did (until owner Q740 removed these commands on 2026-12-04) so this happened on the second failed patch instead of after many:

- `dori fix-attempt` refuses a second attempt on one metric with no improvement unless it comes with at least three competing hypotheses and one discriminating test each (`HYPOTHESES_REQUIRED`, exit 5). With them it logs `STUCK_BRANCH` and puts them into the area's hypothesis tree. `--improved` resets the count after a fix that did move the metric.
- `dori fork-explore` runs the tests side by side (GPU ones queue on the heavy slot) and prints one table; for E7 that is reward x2, a swing-sigma log, a value probe before and after a dump, and a reachability check of the dump point, all reporting the dump count.
- At the third attempt the lane is told to search outside first (`dori research-hint`: here, "policy gradient action std collapse" is a known failure mode with known remedies such as an entropy bonus or a std floor).
- The search goes through omo's ulw research, and that only starts from what is typed. omo attaches its ulw-research skill pointer only to typed input that names `ulw research`. A text that starts with a `[TAG]` such as `[LEAD]` is masked whole, and a brief that mentions the skill is not typed input. So the old `[LEAD] ... search outside` text never started it: no lane session on the host ever showed the pointer. The text now starts with `ulw research ` and the question built from the lane's records, and `dori research-check` reads the session log for the pointer (`omo-ulw-research:skill-pointer`) and a read of `ulw-research/SKILL.md` instead of trusting that the lane started.
- A read means a call that reads the file, not any call that names it. The first check counted any tool call whose arguments held `ulw-research/SKILL.md`. On a re-send in the same session the lane did not read the skill again, but it recorded a `dori tree add` finding whose text said "the session log shows ulw-research/SKILL.md was read", and the check reported `RESEARCH_STARTED`. It now counts only the `read` tool on that path, or an `eval`/`bash` call that opens the file (`Bun.file`, `readFile`, `cat`, `sed`, `head`, ...); quoting the path in a finding, an `echo` or a note does not count. The read must also come after the re-sent text reached the session: live, a lane still busy with the first send read the skill a few seconds after the re-send was typed but before it got the new text, then only quoted the path in a finding; that read is the first send's.
- The tree goes into every new brief for that repo, so the next lane sees "reward too small: falsified" and does not start from it again.
- Before the next expensive step (a nine-seed run), `dori challenge` gets a model of another family to argue against the plan, and `dori intent-check` compares the lane's new direction with the owner's goal in their own words, which catches a lane that has started optimizing a proxy.

## 10. The lead routes; it does not make the change itself

One day a Dori worked through a run of small requests by doing them itself: it renamed folders and the services that pointed at them, swapped a bot token in an env file, edited its agent config, and handed a few pieces to in-process child tasks. Each step was quick and each one worked. The owner still told it to stop and open a session for every job, however simple: none of those changes had a thread, a brief or a Done check, so the owner could not see what had changed or whether anyone had checked it, and while the Dori was busy editing, new messages waited.

Open a lane with `dori launch` for every change, even a one-line one, with a `Done =` signal that reads the result back. Keep for yourself only what changes nothing: reading to answer, launching, pausing and closing lanes, checking a done claim live, and messaging. A child task or subagent inside your own session is not a lane. The rule is in `SKILL.md`, "Every change goes to a lane".

## 11. The tool owns a thread's status mark

The owner asked why a thread was called "🔄 🔄 Dori ...". The lead had opened it with a title that already began with "🔄 ", and the code that opens a thread adds its own "🔄 ". On close only the first mark was swapped, which gave "✅ 🔄 ...".

- Pass a plain title. Never start it with 🔄, ⏸️, ✅, ⏳ or a `[working]`-style word.
- Every status change (reply, wait, done, a card asked or answered, a reopen, `dori close`, the automatic close) now strips all leading marks and writes exactly one, so a name that already stacked marks heals at its next status change.
- A local thread opener of your own (a `kit.ts` `openThread`) must do the same: strip every leading mark from the title before it adds one.

## 12. Tangled card answers and the rename limit

Three question cards went up in one thread in quick succession. The owner answered two by button and the third by voice in the thread, and the lead resolved that one by hand. Every ask, answer and resolve renamed the thread (⏸️ and 🔄). Discord allows about two renames per ten minutes per thread, so one rename came back 429 with `retry_after` 340 s. It was logged and dropped, and the title stayed wrong.

- Thread status renames now go through one queue per thread, persisted in `thread-status.json` next to `questions.json`. A burst becomes one rename. A 429 keeps the rename with the time Discord gave (`THREAD_STATUS_PENDING`), and `dori inbound discord` applies it then (`THREAD_STATUS_APPLIED`), also after a restart. Only a refusal that waiting cannot fix is dropped (`THREAD_STATUS_DROPPED`). A one-shot command never waits out the limit itself: it leaves the rename for the listener.
- The mark comes from the truth, not the last event: a closed lane is ✅, any open card in the thread is ⏸️, otherwise 🔄. A reply or an answer while another card is still open leaves ⏸️.
- When the owner answers in text in a thread where a card is still open, the inbox row carries `open_cards` and a `note` (`card Qn still open, owner replied in text`), and the listener prints `CARD_STILL_OPEN`. It never resolves the card on a guess. Read the reply, then `dori resolve <Qn> --answer "<the answer, short>"`: the card folds into its record the way a tap folds it (2026-10-13: a card answered in text and resolved kept its buttons until it was folded by hand). Resolving the last open card turns the thread 🔄.
- A local script that renames threads directly (a `kit.ts` `setThread`) must not retry inside the 429 window either. Write the rename to the same `thread-status.json` and let the listener apply it.

## 13. A reviewer that never writes the review

The E7 lane ran `dori challenge` on its next-run design three times and got no review each time (exit 1). The grok reviewers answered with one line, roughly "I will check the files first, then write the three sections", and stopped: the reviewer runs with no tools and one reply, the plan cited other files, and the model spent its only reply announcing that it would read them. The lane tried another model, a "this file is self-contained, write the three sections now" note inside the plan, and another working directory; none helped. The gpt and gemini reviewers failed for a different reason: their provider ids (`github-copilot/...`, `google/...`) were not logged in on that machine, and omo exits 1 with a pointer to its docs.

- The first fix (fork PR #31) told the reviewer it had no tools and retried a reply without the headings. It helped, but it treated the symptom, and a reviewer without tools thought for 3.5-7 minutes, past the old 5-minute limit.
- The root cause, found by reproducing the failure from the exact plan and tree: `omo -p` runs the reviewer as an agent, and an agent run ends at the first reply without a tool call. Given a plan that cites files and results, an agent model's habit is "announce, then read"; with `--no-tools` the announcement was the whole output (5 of 5 runs; the json event stream held nothing more, stop reason `stop`, no tool call, a few hundred tokens). Changing only `--no-tools` to read-only tools (`read,grep,find,ls`) in the plan's repository turned the same inputs into complete reviews (4 of 4, 7-8 reads each, about 3 minutes) that cite the real numbers. That is now the default; the stricter retry stays as a safety net.
- Reviewer ids are checked against `omo --list-models` and the logged-in providers before any call. A model on a provider that is not logged in is called on one that is; one no logged-in provider offers is skipped with the reason. `omo auth check` alone is not enough: it reports a subscription provider served by an extension as `not_ready` (`provider_not_found`) while its accounts are logged in, so an account that is not blocked also counts.
- The default order is the best GPT, Claude and Grok model a subscription login offers, then a second model of each. The first that writes a review wins; `--all` asks one of each family when one review is not enough.

## 17. One piece of work, one thread: reuse the existing thread, merge the rest

One morning a single piece of work had spread over several threads: lanes that only continued earlier work were launched into new threads, and follow-ups got threads of their own instead of going back to the first. The lead folded them into one, and the owner asked for exactly that from then on: when work is the same as, or continues, earlier work, keep it in the existing thread; when a thread's work is done, close it and carry what remains in the thread that goes on. Several threads for one job split the history the owner has to read across places, show more open work than there is, and leave status marks on threads nobody updates any more.

- **Look before you open.** Before you open a thread for a request, check the registry (`dori sync`) and the open threads for one on the same repo, topic or goal. If one carries the same work or the work this continues, use it.
- **Reusing is passing the ref.** `dori launch` opens a thread only with `--thread new` (#30): `--thread <adapter>:<id>` puts the lane on the thread you name. A thread that already has messages keeps them (`THREAD_START_SKIP`); only an empty one gets the lane's first message. A lane working in a thread makes it 🔄: one a closed lane left ✅ (archived) or ⏸️ is unarchived and marked 🔄 as the lane starts (`THREAD_REOPEN`; 2026-11-02 a port lane put on the thread its comparison lane had just closed stayed ✅ until the owner wrote there). `dori set-thread <key> <ref>` moves a lane that is already running onto another thread, and reopens that one the same way. Several open lanes may share one thread.
- **Merge when a thread's work is done.** Close the finished thread, move what remains to the thread that carries on (repoint its open lanes with `dori set-thread`; `dori resolve` an open question card there and ask it again in the other thread), and post a one-line "(merged)" note in both threads with a link to the other, so the owner can follow the work from either side.
- **A shared thread is done only when its last user is.** Two lanes (dori-dedup-fork and zzangdori-dedup-local) shared one thread; when the first closed, the automatic close ran `hooks.threadDone`, which renamed the thread to done and archived it while the second was still working there, and the lead had to set it back by hand. Closing a lane now looks at what else maps to its thread first. While another open lane (paused counts) or an open question card is on it, `dori close`, the automatic close in `dori watch` and the claim settle post the closing lane's result (`<title>: <text>`; straight to Discord with a token, so even a waiting mark stays, else through `hooks.threadReply`) and leave the thread's status as it is: no `hooks.threadDone`, no rename, no archive (`thread left open: open lane <key> uses it too` or `open card <Qn>` in the receipt). The last lane to close marks the thread done. Never mark a shared thread done by hand early either (`dori thread done` and `dori thread set ... done` do not check for other lanes). When the last lane closed while a card was still open, the thread stays open; once the card is answered and nothing else is on it, close it with `dori thread done`.
- **By hand too, and working beats a card.** The same check later showed two gaps. `dori thread done` typed by the lead archived a thread that still had an open lane and an open card; it and `dori thread set ... done` now make the closing check themselves (`THREAD_LEFT_OPEN`; `--force` to override, with a `THREAD_DONE_FORCED` warning), and a lane's own close tells it which lane is closing (`DORI_CLOSING_LANE`). And an open card turned a lane's working report into ⏸️, so the owner saw "waiting on you" while the lane kept working. ⏸️ means nothing is left on our side: while a lane in the thread is working (or not-done), it shows 🔄 whatever card or wait is open; ⏸️ comes only when no lane there works.
- **Closing the last working lane hands the thread to the owner.** A re-verify closed the only working lane of a thread with an open card: the result was posted and the thread stayed 🔄, although nothing was left on our side. The post leaves the mark alone, and the closing lane still counted as working while it ran. Now a close that leaves the thread open asks for ⏸️ once the lane is recorded closed, when only an open card or a paused lane is left (a paused lane waits on a human, so it does not keep 🔄; `dori resume` turns the thread 🔄 again). Another lane there that is working, not-done or done-claimed (the lead still decides) leaves the mark as it is; ✅ and archive come only when no open lane or card is left. Cards are read again after the cleanup, so one answered meanwhile does not bring ⏸️ back. The `hooks.threadReply` fallback gets `DORI_CLOSING_LANE` too, so `dori thread reply` does not count the closing lane.

## 18. Change the feature that exists; do not add a parallel one

The owner's rule: when something already does a job, change it instead of adding a new feature beside it. A parallel feature doubles what has to be documented, tested and kept in step; the old one keeps its flaw; and the next lead or lane cannot tell which of the two to use. The cheap moment to catch this is the brief, before a lane has built anything.

- Before you write a brief that adds a command, flag, hook, service or rule, look for what already does that job: `SKILL.md`'s command table, `references/scripts.md`, the config keys and the code.
- A brief that adds a feature says which existing feature does the same job and why it cannot be fixed or extended instead. If nothing does that job, the brief says that in one line.
- When the existing feature is wrong or too narrow, the lane changes it in place, with its docs and tests. Keep an old flag or name working only when something still depends on it, and say so in the PR.

## 20. Owner instructions: common rules go into the fork, local ones stay local

Rules the owner gave piled up in one Dori's local handoff notes, where every other Dori running this skill never saw them, and some host-specific notes leaked into the shared skill. The owner's rule since: each instruction is filed when it arrives, as common (it holds for every Dori) or local (it holds for this Dori or this host only), and the owner is asked when that is unclear.

- **Common** goes into the fork's `SKILL.md` (or the `references/` file it belongs in), generalized: no names, ids, hosts or paths of one setup. It reaches every Dori with the next update, and the local copy is deleted once it is merged.
- **Local** goes into the local agent instructions or handoff file next to that Dori's config: a host's paths, an account, a person's preferences that are not a rule about how a Dori works.
- **Unclear** (a rule that might be a preference of this owner, or a fix for one host's quirk): ask the owner which it is before filing it, with your pick.
- The fork is the original and the local layer keeps configuration only, so a common rule left in local notes is a rule the other Dori break.

## 21. Two Dori on one host: each runs on its own dori.env, whatever the parent environment

After a power outage on 2026-10-13 the second Dori posted in its own channel as the first Dori's bot. At boot the first Dori's `dori-lead.service` (`EnvironmentFile=dori.env`) ran `self-restart.sh`, which exported the file again; its `aoe session start` was the first tmux command after the boot, so it started the tmux server with that environment. tmux keeps the server's start environment as its global environment and hands it to every pane it opens: all sessions, the second Dori's included, had the first Dori's token, inbox, card store and lead. The second Dori's wrapper named its own `dori.env`, but a variable already set won over the file, so the inherited token won.

What holds now:

- **Nothing hands a Dori's variables to aoe or tmux.** `dori-lead.service` has no `EnvironmentFile`; `self-restart.sh` reads its env file without exporting it, runs `aoe` without any `DORI_*`, and drops `DORI_*` from the tmux server's global environment before it starts or restarts a session; every `aoe` and `tmux` the CLI runs gets no `DORI_*` either, and no `aoe`, `tmux`, `herdr` or `hc` call gets the caller's omo session (`PI_SESSION_*`, `PI_GOAL_STORE_FILE`, `PI_PROVIDER`, `PI_MODEL`, `PI_REASONING_LEVEL`, `OMO_BROWSER_ENGINE`) or monitor marker (`SENPI_MONITOR_*`): an hc core a lead's shell started handed the old lead's session to the next lead and its monitors (MooDori `hc:t1`, 2026-11-11). A unit that loads `dori.env` for its own process is fine; one that can start the tmux server must not.
- **A Dori's own file beats another Dori's environment.** Inherited instance variables are never used: tokens, ids, inbox and the rest come only from the file. A differing bot token used to mark another Dori's environment, but a lane given its Slack token as a file has no token to compare, and another home's inbox or Slack API then won (#201 reviews 5-7).
- **The directory says which Dori.** List the other Dori under `instances` in `~/.dori/config.json`; a plain `dori` run in its `defaultCwd` uses its config and `dori.env`.
- **A post as the wrong bot fails instead of going out.** Set `discord.botId` in each Dori's config; every Discord write checks the token's bot and refuses with `DISCORD_BOT_MISMATCH`.
- **Starting the other Dori.** The lead starts it through `self-restart.sh` with that Dori's `DORI_CONFIG`, `DORI_ENV_FILE` and `DORI_STATE_DIR` set, not with a bare `aoe session start`, so the tmux global environment is cleaned first and the failure notice goes to that Dori's channel.
- **Check after a reboot:** `tr '\0' '\n' < /proc/<pane pid>/environ | grep ^DORI_` in each Dori's pane shows no other Dori's token or paths, and `tmux show-environment -g | grep ^DORI_` is empty.

## 22. A read mark that returned success can still leave the badge

On 2026-10-14 the owner found two unread messages in one of a Dori's KakaoTalk group rooms. Its watcher had taken both in (13:16 and 13:17 UTC) and marked the room read each time; it marked a room read only when its read cursor moved and printed a line only on failure, and that Dori's session had never received one `KAKAO_MARKREAD_FAIL`. So retrying failures alone would not have cleared the badge. The watcher also lived only in that Dori's local `bin`, where no other Dori could use or fix it.

- **Keep what was marked read apart from what was read.** `kakao-markread.json` sits beside `kakao-cursors.json`; a room whose cursor is ahead is marked again with backoff, and a restart retries what is still pending.
- **Do not trust a success code for something the owner sees.** A mark counts when the server's read mark reaches it (#24). A sweep marks again only an unread room not yet confirmed that way: re-arming confirmed rooms printed the same `KAKAO_MARKREAD_OK` every five minutes for half an hour.
- **`chat list` is a delta.** agent-messenger's `kakaotalk chat list` returns only chats changed since the account's last sync (it can return `[]`), so "no unread rooms" from it proves nothing; use its counts as a hint only.
- **A helper one Dori needs today goes into the fork anyway** (#20): off by default, with that Dori's ids, names and paths in its `dori.env`. The local copy is deleted once the fork's version runs.

## 23. The owner can call a Dori from any channel

On 2026-10-14 the owner mentioned a Dori's role in a thread under another agent's channel with a request. The listener took only the Dori's own channel, its threads, DMs and the pair channel, and dropped everything else without a line in its log, so the request never reached the inbox and the owner had to ask whether the Dori had seen it. The message carried the Dori's managed role in `mention_roles` (its `mentions` list was empty): typing `@<Dori>` often picks the bot's role, not the bot user.

- **Being called counts wherever it happens.** An owner message anywhere in the guild that mentions the Dori's bot user or one of its roles is a `scope:"mention"` row with a `link`. The roles are read from the bot member at start (`DISCORD_MENTION_IDS`); `discord.mentionRoleIds` adds others. Each Dori has its own bot and role, so a mention of the other Dori stays the other Dori's.
- **Called is not owned.** Answer a mention in the Dori's own channel or work thread with its link (the link takes the eyes off). A channel another agent owns is read, not written; the eyes on the owner's own message are the only mark the Dori leaves there, and only when it was called. The owner's other messages there stay ignored.

## 24. Confirm a read mark on the server, not by its reply

On 2026-10-14 the owner still saw "1" on messages a Dori had read in KakaoTalk, a day after the retry and sweep fix (#55). Its own record said every room was marked. On the server, its read mark in the busiest room had stopped at 04:21 UTC with four messages unread after it: from then on every `mark-read` was acked with status 0 and dropped. Sent alone in a fresh session, NOTIREAD did nothing (five tries). After SYNCMSG of the room from the account's read mark in the same session, it moved the mark (unread 6 to 2, then 4 to 0). Retries and sweeps had repeated the dropped call.

- **Read the result back from the place the other person sees.** A mark counts only when the account's own read mark (CHATONROOM watermarks) has reached the message, read in a separate session; anything short of that is a loud `KAKAO_MARKREAD_FAIL` with the server's mark.
- **A changed protocol call is tried live before it ships.** The packet shape that moved the mark is the one the watcher sends; an untried variant (a one-message sync window) was caught by `dori challenge` before the PR.
- **A sync the server answers "not OK" is not a sync.** On 2026-10-30 every mark in a room whose read mark was days old failed again, first blamed on that morning's agent-messenger 2.40.0 update, though the same failure showed on 2.38.1 hours before it. From such a mark SYNCMSG came back `isOK: false` with `minLogId` 3960899371008000000, the server's floor, and the NOTIREAD after it was acked and dropped (the room's unread count stayed 1). Synced once more from the floor (`isOK: true`), the same NOTIREAD moved the mark to the message. Rooms that seemed to recover had only moved by the Dori's own replies. The watcher now re-syncs from `minLogId` when the server names one.

## 25. A room the server keeps no read mark in is not marked, and no mark is retried forever

On 2026-10-16 a Dori's account was signed in again and a new room appeared: "카카오계정", where KakaoTalk sends account notices. Every mark there ended in `KAKAO_MARKREAD_FAIL`: the account's read mark stayed at the same id while the newest message moved past it, and the watcher retried with a growing backoff without end, so the monitor kept raising an alarm about a room nobody reads. Its CHATONROOM says why: room type `PlusChat` (a KakaoTalk channel, `writable: false`), and the account's own read mark in it unchanged after the watcher's synced marks. That the server ignores NOTIREAD in every channel room is inferred from this one room.

- **Decide by the room's type, not its id.** Types the server keeps no read mark in (`PlusChat`) are skipped, with one `KAKAO_MARKREAD_SKIP` line; the type comes from `chat list` or the mark's own CHATONROOM. Every other room still counts a mark only when the server's read mark reaches the message (#24).
- **A retry has an end.** Five failed tries at one message give one `KAKAO_MARKREAD_GIVEUP` and stop until a newer message arrives; that point survives a restart. An alarm that repeats with nothing new to say hides the next one that matters.

## 26. A lane that waits all night runs out of turns of its own

omo stops a session that keeps running without anyone typing: after 150 turns it started by itself since the last typed message (`engineTurns.maxPerUserInput` in omo's settings; 12 tool-free ones in a minute is the other limit) it starts none until a message arrives, and shows "Paused: the agent started 150 turns on its own since your last message. Send any message to continue." Goal continuations, monitor notifications and task or eval completions all count. On 10-16 a lane that waited overnight for an 08:06 KST check paused at 03:29 KST (184 of its 193 turns were goal continuations) and its 08:06 monitor wake was refused; the watch said nothing because the screen still showed `◉ watching`. Since then `dori watch` reads the pause from the transcript, prints `LANE_AUTOTURN_PAUSED` and types one message that lifts it, at most `autoturnResumeMax` (3) times a day per session, so omo's guard against an endless self-driven run stays. Raising `engineTurns.maxPerUserInput` would only move the stop; to not need the resume, a lane that waits for a set time arms one monitor gate for that time and ends its turn, instead of re-checking on every goal continuation or wake. To turn the stop off, set `"engineTurns": {"maxPerUserInput": 0}` in `~/.omo/agent/settings.json` (new sessions at once, running ones after `/reload` while idle, which keeps context, background jobs and monitors). The owner chose that on 2026-10-17 (Q197: "한도 없애기(0) — 안 멈춤, 폭주 막는 장치는 우리 감시만 남음"). Then the watch is the runaway guard: `LANE_AUTOTURN_LONG <key> <turns> <last user message time>` every `autoturnLongTurns` (300) turns a session started on its own since its last user message.

## 27. A lead that runs away does not read its own alarm

On 10-17 the owner turned omo's own turn limit off, so `LANE_AUTOTURN_LONG` became the only runaway alarm, and asked "how do you or the other Dori find out when one of you runs away?" For a lane the alarm reaches its lead, but the lead's own alarm went only to its own watch log and pane, which a lead caught in a loop is the least likely to read. Since then the lead's `LANE_AUTOTURN_LONG` and `LANE_AUTOTURN_PAUSED` are also posted once each to the pair channel, where the other Dori reads them as a `pair-bot` row, as plain bot posts without mentions. They went to the owner's channel too until 2026-10-20, when the owner asked for no machine output in his channel ("이렇게 메세지 남기는거 없애라고"); the owner's channel now gets them only on a host without a pair channel. The other Dori types one short check message into the named pane without asking the owner and never stops it: a typed message also resets the run count, and the owner decides anything more.

In the live check right after the merge the other Dori sent two checks 27 seconds apart, one for the runaway post and one for the pause post of the same fake lead, although its guide said one per pane in 30 minutes: its context had been compacted, and each post asked for a check again. A rule only in the guide relies on the reader's memory, so the watch now posts an alert within 30 minutes of the last request with a `repeat` head and words that ask for nothing.

## 29. A Dori's state is in local git, to put it back when it breaks

On 10-17 at 21:56 KST the owner asked for the Dori's state files to be kept in git like their memory: "나는 그냥 너네들 상태가 잘못됐을때 깃으로 복구하려는거야". The lane registry, the question cards, config, handover notes and the many small mark files had no history, so a broken lane record or a bad config edit could only be repaired by hand. He also worried that the Dori would get slower ("도리들이 빠딱빠딱 안할수있어서") and said git was not worth it if it became a burden.

- **Restore is the point.** `dori state-git log` lists the commits in the owner's time zone; `dori state-git restore "yesterday 21:00"` (or a commit) puts every tracked file back, after committing what is there, and prints how to undo it. Ignored files are never touched.
- **Nothing waits on it.** The commit runs in `dori-lanes` as its own loop every 10 minutes, only when something changed, under `nice`/`ionice` with a timeout; a failure is one `STATE_GIT_WARN` line, a stale `index.lock` is removed on the next run. No lane, lead or listener step calls it.
- **No secret and no message text goes in.** Env files, inbox and answer logs, events, briefs (they quote the owner), logs, models and big files are excluded by the fork's defaults; a staged file with a secret's name or a token's shape is refused, by the loop and by the `pre-commit` hook for a manual commit. The repos are local only unless the Dori's config names a private backup repo (below); `pre-push` refuses every other push.
- **The private backup (10-18 00:19 KST: "로컬 도리들은 비공개 레포로 올려두기 그리고 푸시는 대기 상태일때 새벽6시에 수행").** One private GitHub repo per Dori (`stateGit.backup.repo`), one branch per directory, so a dead host can be rebuilt from a clone. What goes up is a snapshot of each repo's HEAD with every refused file left out, never the local history (its commit messages quote the owner, and a past commit may have held a secret). The push waits for a quiet moment: the loop tries at 06:00 KST and every 30 min while the lead or a lane is mid-turn, a heavy job runs or a git lock is held, and skips the day after 07:30. Before each push the repo must be private, the lead must have approved the first push after reading `backup preview`, and every file is checked for secret names, token shapes, the real secret values on the host (env files, `gh auth token`, tokens pasted into an inbox) and the owner's messages word for word (the directive ledger, AGENTS.md and HANDOFF keep his words on purpose).

## 30. The owner's long work opens with a thread

On 10-19 at 08:40 KST the owner asked why there was no thread for work he had asked for, and then for one to be opened: two lanes he had requested through other Doris had been launched without `--thread`, so their progress had nowhere to go but the lead's console. `dori launch` took a missing thread silently, and only the next day's directive audit would have listed it. A minute later he made it a standing rule: "앞으로 내가 요청한 긴 업무에 대해서는 스레드 열어" (directive long-work-thread).

- **Pick the thread at launch.** (Until owner Q740, 2026-12-04, `dori launch` refused a lane with no `--thread` as `LAUNCH_NO_THREAD`; now such a lane opens without a thread, as upstream does.) Pick one: `--thread <ref>` for the open thread the work continues (#17); `--thread new` to have launch open one named for `--title` in this Dori's own channel (`THREAD_OPENED`, then the lane's first message); or `--no-thread "<reason>"` for a lane the owner did not ask for (an internal check, a scratch test). The reason goes into the registry and the watch log (`LAUNCH_THREADLESS`).
- **In the channel of the Dori that runs it.** A request relayed by another Dori through the pair channel still gets its thread in the channel of the Dori that runs the lane, where the owner reads it. A channel id as `--thread` is refused (`LAUNCH_THREAD_IS_CHANNEL`): status marks only go on threads (#11).
- **Short requests stay in the channel.** This is about long work, a lane. A short request is still answered in the channel, and on a Dori whose owner wants threads only for what needs his permission or approval, an approval card still gets one. Read together: work with an approval card and the owner's long work get a thread, a short answer goes in the channel.
- **Running sessions are not gated.** `dori adopt` registers a session that is already running, older lanes without a thread among them; `dori set-thread` gives such a lane one later.

## 31. Related lanes stay in one thread: launch shows the open ones first

On 10-19 the owner's long work all had threads (#30), but related lanes were spread over them: three install guides for one product (mac, then Linux, then Windows, an hour apart) each opened a thread of its own, and the first step of a migration opened a new thread instead of going to the work thread where its plan was written. Only the girder lanes, launched with `--thread <ref>` by hand, stayed together. #17 asked the lead to look for an open thread first, but nothing made that look happen. At 11:38 KST he asked: "지금 스레드를 내 요청 때마다 만드는 건 좋은데 관련 있는 레인들은 하나의 스레드에서 관리하는 것도 지금 적용이 돼 있을까?" (directive related-thread).

- **`--thread new` looks first.** Before it opens a thread, `dori launch` reads the registry for open work threads (a lane open there, or closed less than `related.recentH` hours ago) related to the new brief, and prints each as a `LAUNCH_RELATED_THREAD` line with its evidence: an owner message the brief links that is in that thread (first), the same link in one of its lanes' briefs, the brief using its lane's `~/.dori/qa/<key>/`, the rare title and brief words they share. It exits 4 with nothing opened.
- **Continue, or say why not.** Pass `--thread <ref>` of the first one (or another one listed) to keep the work there. When it is other work, `--thread new --why-new "<reason>"` opens the new thread and keeps the reason (`LAUNCH_NEW_THREAD_WHY`, registry `whyNew`). With no related thread nothing changes: `--thread new` opens at once.
- **A suggestion, never a join.** Attaching a lane to the wrong thread mixes two pieces of work in front of the owner and is worse than a new thread, so launch never picks for you, and words alone (no link) count only above `related.minScore`. A lane's name in the brief, the same cwd and how recent a thread is are shown as evidence and add nothing.
- **The channel rule stays.** `LAUNCH_THREAD_IS_CHANNEL` (#30) is checked first, and a channel is never offered as a thread.

## 32. A lane's result reaches the owner's thread once

Owner 2026-10-21 07:19 KST "지금 왜 두번씩 답변하는지 별도로 이 원인을 명확히 밝혀내". On 2026-10-20 eleven lanes put the same result in the owner's thread twice, 30 s to 6 min apart: the brief asked the lane for a short line in the thread, the lane posted it (`dori thread reply` or `dori send`), then its close posted the claim's `--summary` (in a shared thread as "<lane title>: <summary>"). #146 send-dedupe did not see it: the two texts differ.

- **The lane's own post counts.** `dori send` and `dori thread reply|wait|done` run in a lane's pane record a post in that lane's work thread (`threadPosts` in its record). A claim made within 30 minutes of the newest one keeps it as the claim's result post. Since owner Q749 the close posts nothing in the thread at all, so that post is the only copy, and the close still marks the thread done when nothing else uses it.
- **Saying which post it is.** `dori claim-done --posted <id|link>` names an older post; `dori close --posted <id|link>` names a result the lead relayed itself. Both only go into the record.
- **For the lead.** When the owner should read a lane's result, ask the lane in its brief for one line in the thread; do not relay that result in the thread yourself as well, and do not answer the owner twice in one thread (one `dori send` and one `dori thread reply` with the same news).

## 33. Each kind of knowledge has one place

On 2026-11-02 a review found what a long-running Dori builds up in five places: the fork's ledger, the host's ledger, these lessons, the lead's memory and the lane reports, with the same owner message in more than one. In one lead's memory, 28 of the 59 owner instructions that carried a message link quoted a message the ledger already cites. Two copies drift: one gets corrected and the other is the one read. The places are now fixed by kind:

- the owner's standing instructions: `reference/owner-directives.md` in each Dori's own omo memory, word for word (owner Q745, 2026-12-05, replaced the directive ledger); the lead copies the items a lane needs into its brief;
- lessons, facts, people, how a piece of work went: the Dori's own omo memory (notes/, people/, a repeated procedure as a skill); a lesson every Dori shares is summed up here as well, a lesson of one Dori or one host stays in its memory;
- lane reports: the record in ~/.dori/qa; memory keeps their gist and path.


## 34. A check that is rarely right is removed, not narrowed

On 2026-11-02 the owner asked for the features that are often wrong to be fixed boldly, and removed when fixing does not work (16:39 KST), and then chose to remove two (card Q442, 17:25 KST). A review had measured both on real data. Memory notes attached to his inbox rows (#227) helped the work he asked for in 5% of today's rows and 15% of a replay, and three ways of narrowing it, run on the same samples, did no better. The periodic owner check ran 1,066 times in 30 days, and one finding stood. 42 of its 43 ungrounded findings had taken the lead's words for his.

- **Measure precision on the live data before keeping a model-made signal.** One that is right one time in ten teaches the lead to skip it, and then it costs a model call and a line in every row for nothing.
- **Remove all of it in one go.** The code, its config keys (the old ones load with a `CONFIG_OLD_KEY` line), the inbox field, the command, the tests and these docs. A half-removed feature still shapes what a reader expects.
- **Keep what the same code still serves, and say why.** `dori intent-check` keeps the reviewer, because a lane asks it at a stage change and its direction is new evidence; nothing reads lane reports on a timer any more. Lane reports and the lead's own memory search stay the way to find a note.

## 35. A thread's mark says whose turn it is, and there is only one

On 2026-11-03 the owner asked for every Dori's thread titles to be checked and made easy to read. A survey read 393 threads across six Dori channels. Three of the eight open ones showed 🔄 while it was his turn: our answer had marked them working although no lane worked there, and one thread kept 🔄 for a day and a half with only paused lanes left. He had once read ⏸️ as "stopped" (2026-10-12), and no thread showed it any more, so "your turn" never appeared in his list. Yoodori's threads carried two marks, because the fork's marks and Autophagy's closing words ("✅ 완료 · ", "⛔ 취소 · ", "⌛ 만료 · ", "❗ 실패 · ") did not strip each other. One failed send showed "✅ ❗ 실패 · …", and another showed a plain ✅ with a failure notice inside. He chose the marks himself (card Q474): 🔄 a Dori is working, 🔔 his answer is needed, ✅ done, ⛔ cancelled, 💤 replaced by a newer one or withdrawn, ❗ failed (his turn), 📌 standing. ⏸️ is retired.

- **The mark follows the truth, not the last event.** A lane working in the thread keeps 🔄. Otherwise an open card, or our own reply (`dori thread reply` with no lane working there), makes it 🔔. Done is ✅ unless Autophagy recorded how the request ended (⛔, 💤, ❗), and then that mark stays, so a failure never shows ✅.
- **Every name has exactly one mark.** Any leading mark of either side, the old ⏸️ and ⌛, and an orphaned closing word ("🔄 완료 · x") are stripped before the one mark is put on. The kind icon (✉️, 🔐, 📬) stays after it.
- **A mark's meaning comes from the code path that sets it.** The proposal first called 💤 "folded with no answer". In fact an Autophagy mail card expires when a newer draft replaces it, it is withdrawn, its approval surface is retired or its Drive folder moved, never because the owner was silent. He asked what it meant before choosing.

## 36. An every-lane directive is narrowed only where lanes' own records say nothing falls out

On 2026-11-04 the owner chose to keep the ledger and narrow the 14 directives every lane got (Q480). His directives must not fall out of a lane that needs them, so each narrowing was replayed with the real picker on 432 lane briefs and checked against what those lanes did, from their session records.

- **Recall is measured on behaviour, not on what the brief seemed to be about.** Narrowing the pair rules to wording about handing work over kept 21 of the 27 lanes that posted in the pair channel. Narrowing them to any Dori's name kept all 37 that did. Narrowing docs-same-pr missed lanes that edited code and docs with no matching word, so it stays for every lane.
- **The template is in every brief.** Its words (구현, 코드, 외부 문서) would put a keyword scope back on every lane, so no narrowed scope may hit the eight steps by themselves (a test checks this).
- **The lead's surfaces do not change with a lane's scope.** A keyword scope also enters the owner rows' hints. On a replay of 2,060 owner messages that doubled the hints and pushed out ones his words called in 26 rows. `briefOnly` keeps the owner rows and opened threads as they were.

- **A small model reads a brief better than the words do, and no shorter.** The owner then chose to have a small model pick the non-fixed entries at launch (Q482). On 20 briefs, against what two other models said each lane needed, the scope rules caught 55 of 97 and haiku 68 to 77, each sending about as many unneeded ones. It chose differently between runs (agreement 0.51) and left out repo entries most, so those stay fixed, which brought it to 80 to 85. He saw the wide swing between runs as room to gain and chose three runs at once, all merged (Q483): 88 of 92 with the repo entries, about 12 seconds of waiting at launch. A lane reads more than before (a median of 28 entries against 19.5). He chose fewer missed directives over a shorter brief.

## 37. A child that stops to wait is not a child that failed

On 2026-11-14 GongDori's E7 lane got "RPC child turn produced no assistant output" from its child tasks (deep-low, gpt-6.1-sol) seven times in one morning, and resumed them by hand each time (#dori-pair 1571034300323991656). Each one had armed a watch and ended its turn with stopReason "stop" and empty text, which is how a child waits. omo-ai 5.1.69 judges a child turn by its final text (`omo-task.js`, completion "final-text"), so an empty turn becomes the failure `child-turn-failed`. The child was not stopped: in st_01a1d86e the turn ended at 05:20:36Z, the child went on by itself at 05:20:45Z, and the lane's resume came after that, at 05:21:03Z. omo has no setting for this. Only its internal "turn" mode accepts an empty turn, and the installed file is not ours to patch.

- **The child says what it waits for.** Every child prompt asks for one `WAITING: <what>` line before a turn that ends on a watch or a detached cell, so the parent gets a reason instead of an empty turn (the lane footer carries the line).
- **The parent reads the status before it sends anything.** That failure, or a WAITING line, from a child that just armed a wait calls for one `task_output`. A running child gets no Continue and no respawn: those cost a turn, and a respawn repeats work that is already in progress.
