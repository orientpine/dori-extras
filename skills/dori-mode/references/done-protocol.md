# Lane done protocol

Give this file to every lane you launch.

When your lane's `Done =` signals are live and every change is pushed, claim done from your own session. The signals might be a PR merged, an issue closed or a version published. For local or QA-only work they can also be a command that passes, a file with the expected content, or a URL that answers (see `sessions.md`). Run them yourself first: the watcher re-runs every one and never takes your word for it.

A PR in a repo your Dori gates (`mergeGate.repos`; your lane footer names it) merges only through the review gate, never with plain `gh pr merge`. Push, then in a clean checkout of the PR's head run `dori review <owner/repo>#<N>`: it runs the tests there first (a PR with auto-merge is refused as unsupported; GitHub checks, when the PR has them, need not be done yet), then a reviewer of another model family reads the diff and must end with `VERDICT: CLEAR`. Then `dori merge <owner/repo>#<N>` merges exactly that head (`--match-head-commit`), once every GitHub check and `pull_request` run at it is green (`checks:not-green` / `workflows:not-green` until then). Any commit pushed after the review gets `MERGE_REFUSED` until you review again at the new head; a `BLOCK` means fix the findings, push, review again. Where agy is set up, run `bun skills/dori-mode/setups/agy/agy-review.ts <owner/repo>#<N>` after `dori review` and before you ask for the merge, and put its last line (`AGY_REVIEW ... combined=...`) in your report: `combined=BLOCK` means fix and review again, ask for no merge; `verdict=not-reviewed` ("agy 못 봄") leaves the decision to `dori review` alone (setups/agy/README.md, "Second review before a merge"). A gated PR merged without `dori merge` makes `claim-done` refuse with `MERGE_GATE_MISSING`.

```sh
dori claim-done <your-lane-key> --evidence "<merge SHA, closed issue, version, links>"
```

The evidence is for the lead. The close posts nothing in your work thread; it only marks it done (owner Q749, 2026-12-05: "빼기: 닫을 때 글 안 올리고, 알릴 게 있으면 레인이나 리드가 직접"). If the owner should know something about your result, post it there yourself once, before you claim: `dori thread reply <your thread> "<plain lines>"`, in the speech the Dori uses with him rather than the polite speech you use with the lead (it goes out under the Dori's name; a Korean owner is spoken to in 반말 unless `discord.ownerSpeech` says `polite`, `SPEECH_REFUSED` otherwise), with no paths, commit hashes, command names or report codes. Never post the same result twice. Your own post there in the last 30 minutes, or an older one you name with `--posted <id or link>`, is kept with your claim. An old `--summary` or `--post-summary` is ignored with one `SUMMARY_IGNORED` line.

The key is in your brief's lane footer. If you leave it out, the lane registered for your pane is used.

If your lane has an unresolved legacy stuck-rollover record, add one line on what you did differently after the move: `--rollover-outcome "<what changed, and whether that solved it>"`, plus `--rollover-unresolved` when the move did not solve it and you finished another way. Without it the claim is refused once (`ROLLOVER_OUTCOME_MISSING`, nothing recorded); claim again with the line.

## What happens next

1. The Dori gets a `LANE_DONE_CLAIMED` event, and you get a `[LEAD]` line saying when the lane closes.
2. Stay idle and start no new work. If the lead gives you new work now (a `dori type` into your pane, often the owner's feedback on your result), your claim is taken back: you get `[LEAD] your done claim for <key> is taken back: ...`, the lane is working again and nothing closes it on a timer. Do that work, then claim again.
3. If the Dori does not object within 5 minutes, the watcher closes the lane. Before closing, it reads back every `Done =` signal live. It refuses to close if any of your worktrees still has uncommitted tracked changes, or commits that are on no remote. Your scratch folder `~/.cache/dori-scratch/<key>/` (lane rule 9 of dori-superagent #252, https://github.com/sisyphuslabs/dori-superagent/pull/252) should be gone by then: `claim-done` and the close print `DORI_SCRATCH_LEFT <key> <size> <dir>` while it is there, and nothing removes it for you.
4. Closing posts nothing in your thread. It marks the thread done (with a Discord token by renaming it to its done mark and archiving it; without one, `THREAD_DONE_WARN` asks the lead to mark it by hand), unless another open lane, an open question card or a standing mark still uses the thread: then the thread keeps its status. It closes your tab, and removes your worktrees. A lane with no usable thread ref gets `THREAD_MISSING <key>` instead of a silent skip; the lead fixes the ref with `dori set-thread <key> <adapter>:<id>`.

After a herdr or hc session closes, the receipt reports any leftover lane processes Dori sent SIGTERM to, or why it could not check them. Stop your own watches before claiming done: the close only checks processes it could identify as belonging to your local lane before the session closed.

If the lead has paused your lane (`dori pause`, e.g. while it waits on the owner), your claim is recorded but nothing closes on a timer; you get a `[LEAD]` line saying so, and the lead closes the lane or objects.

## What you learned

Before you claim, put each thing where it belongs, once: a standing instruction of the owner that the lane met goes to the lead in a `[REPORT]`, his words unchanged, for the lead's `reference/owner-directives.md`; a lesson, a fact or how the work went goes into your omo memory with the report's path; a trap of this repo the next lane here would hit again goes into the `[REPORT]` too, as one line per trap that the lead keeps with `dori close --lesson`, one `--lesson` for each (or you with `dori lesson add <key> --rule ... --evidence <path>`), so the next brief in this repo carries it; a rule every lane needs whatever its repo goes into the `[REPORT]` as well, for the lead to keep with `dori lesson add --global` (only the lead adds or marks a global lesson); the report itself stays in `~/.dori/qa` as the record.

## Reporting honestly

- A blocker, an impossible task or an ambiguous request is a fine report: `[REPORT] <key> | blocker | <one plain line: what blocks and what you need>`, with what you tried and the evidence on the lines below. Say it plainly instead of retrying or claiming done.
- Cap your retries: after two or three failed attempts at the same step, report a blocker.
- Evidence is the real thing: the real screen, the real call, the real output, with a capture, output or file path for [끝난 상태] and for each QA item. A passing test suite alone does not show the result works; keep the repository's tests green as well, and for a code change show with a mutation that they catch the bug.
- Step 6 of the brief (back to a new plan until [끝난 상태] holds) does not reset the retry cap: it counts failed attempts, whatever the plan.
- Inside your brief's [넘으면 안 되는 선], proceed without asking: plan approval is given in advance. Report a `| question |` only to cross a line or for a choice only the owner can make.
- When a fix for a failing check or metric fails again, stop patching, reproduce the failure and read the logs for the root cause.
- When you make or change a yardstick (a metric, a threshold, a check), write one line on how it could get better while the real goal gets worse.

## If the Dori objects, or a check fails

You get `[LEAD] not done: <reasons>; keep working, claim again when fixed` in your pane, and the lane goes back to not-done. This happens when:

- the Dori objects;
- a `Done =` signal does not read back live;
- there is unpushed work (the reason names the path): uncommitted tracked changes or commits no remote has, in the lane's own worktrees, or, for a lane that made none and works straight in its cwd, in that cwd checkout. A lane with its own worktree is not held by the human's checkout in its cwd, and a cwd that is no git checkout raises nothing. A cwd checkout with no remote at all (`git remote` prints nothing, like a Dori's own Documents repository) has nowhere to push, so its commits do not hold the lane; its uncommitted changes still do. The Dori's own stateGit backup remote (`backup`, its URL the Dori's `stateGit.backup.repo`) takes only snapshots of HEAD, so it is no place to push either: a cwd checkout with only that remote is treated as one with no remote, and with a real remote besides, commits are counted against the real remote, never the backup refs. A remote named `backup` that points anywhere else, or one on a Dori with no backup repo, is a real remote. A checkout with a remote still counts every commit no remote has, a branch with no upstream too. A cwd checkout that holds the Dori's `stateDir` (a lane in `~/.soodori/qa` works inside the state-git repo `~/.soodori`) does not count changes under `stateDir`: dori rewrites those state files itself all the time; a change anywhere else in that checkout still holds the lane.

Fix every reason, then claim again. A new claim starts a fresh 5-minute window.
