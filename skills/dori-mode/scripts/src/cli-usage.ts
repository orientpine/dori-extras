import { USAGE_MIDDLE } from "./cli-usage-middle.ts";
import { USAGE_END } from "./cli-usage-end.ts";

const USAGE_START = `dori <command> [options]

  lead                                 print the live lead as "<aoe-id> <tmux-session>" (herdr: "<omo session id> <pane>"),
                                       " stopped" after it when its session or agent is not running
  wake-check [--account USER --via "PREFIX {account} TARGET-DORI"]
                                       check the lead once; fall back to its existing revive after watch's recovery window
  serve [--log FILE] [--only TAG ...] [--install-task]
                                       keep this Dori's loops running in one process where there is no systemd (native
                                       Windows): watch, freshness, dead-panes, guard, state-git, inbound discord and the
                                       session watcher, each started again when it exits, every line stamped and tagged in
                                       --log (default <stateDir>/serve.log); --install-task registers it with the Windows
                                       Task Scheduler to start at logon with no execution time limit
  revive <lane key | pane> [--text T]  start the recorded omo session again (omo --session-id): in the pane whose agent is
                                       gone, or for an open lane whose pane is gone in a new pane that the record then names;
                                       wait for its prompt, type T; REVIVE_OK|REVIVE_FAIL; a live agent: REVIVE_ALREADY_RUNNING
  launch <key> --title T --brief FILE --done "merged o/r#N; closed o/r#M" [--thread REF|new [--why-new "<reason>"] | --no-thread "<reason>"] --cwd DIR [--model M] [--tag T ...] [--done-weak-ok]
         [--goal "owner words"] [--use-gpu] [--dry-run]
         [--wall-minutes N|none] [--token-limit N|none] [--cost-limit N|none] [--activity-path FILE ...]
                                       --thread REF for the open thread the work continues in, --thread new to open one
                                       named T in this Dori's own channel (DORI_DISCORD_CHANNEL; THREAD_OPENED, then the
                                       lane's first message); neither opens the lane without a thread, --no-thread
                                       "<reason>" keeping why (LAUNCH_THREADLESS, kept in the registry); a channel id as
                                       REF: LAUNCH_THREAD_IS_CHANNEL, exit 4, nothing opened.
                                       --thread new first looks for related open threads (a lane open there or closed
                                       less than related.recentH hours ago; an owner message the brief links in it, the
                                       same link, its ~/.dori/qa/<key>/ folder, shared title and brief words): found, it
                                       prints a LAUNCH_RELATED_THREAD line per thread with its evidence and exits 4,
                                       nothing opened; pass --thread REF to continue there, or --why-new "<reason>" to
                                       open a new one anyway (LAUNCH_NEW_THREAD_WHY, the reason kept in the registry)
                                       prints LAUNCH_DONE_WEAK (and still launches) when every Done signal only checks
                                       files or text; --done-weak-ok silences it. --goal keeps the owner's words for
                                       the thread's first message (discord.laneStartText {goal}); --dry-run prints the brief
                                       as the lane would read it and opens nothing. The session starts with config
                                       launchEnv (aoe), e.g. the GPU hidden; --use-gpu starts it without, and the
                                       registry keeps that for restart. The brief is the lead's text: no step
                                       block and no owner directive is added (owner Q738)
  backlog [list [--all]|add <id> --title T --brief FILE --done "..." --cwd DIR [--priority 1-9] [--thread REF|new | --no-thread "<reason>"] [--why-new R] [--goal "owner words"] [--tag T ...] [--ask "<question for the owner>"] [--read-only] [--owner-link URL] [--by owner|lead]|drop <id> [--reason R]|decide <id> [--question Q --hash H] --text "<the owner's answer>"|tick [--force]]
                                       the list of work the owner or the lead put by hand (no GitHub import): with
                                       config backlog.enabled, the freshness loop of dori-lanes runs a pass every tick: a
                                       running item whose lane closed is done (BACKLOG_DONE), an item with --ask puts one
                                       backlog-ask row in the lead's inbox and never starts before decide (BACKLOG_ASK), and
                                       the next open items start at once by priority through dori launch (its footer
                                       and work thread; --thread new by default) under the lane key bl-<id>
                                       while fewer than backlog.maxLanes backlog lanes of this Dori and backlog.hostMaxLanes
                                       of all Doris on the host run, at most backlog.maxStarts a pass, and, checked before
                                       each start, a model account is free and dori can-launch and the load guard allow
                                       (BACKLOG_STARTED; BACKLOG_HOLD and BACKLOG_WAIT when that changes or at a
                                       backlog.everyMin sweep). With backlog.writeNeedsOwnerLink an item without --read-only
                                       and without a checked --owner-link asks the owner first; --read-only items launch
                                       with a read-only rule. A refused launch holds the item at once, a backend failure
                                       after two tries (BACKLOG_HELD, a backlog-held row) until add replaces it or drop.
                                       backlog.feedCommand (YooDori's dashboard todos) is read at each sweep: an entry the
                                       owner approved by card (auto_applied false) works within its own scope, any other
                                       only reads and drafts (the limit is added at each launch from the item's state, and
                                       bound to the entry's content: changed content asks again, decide --question --hash
                                       answers that one question); an entry on hold (보류) waits, one finished or gone on
                                       the dashboard drops its open item. backlog.dayReportAt sends one backlog-day row a day.
                                       tick runs a pass by hand (--force: a sweep now, even when off)
  adopt  <key> --pane ID --title T --brief FILE --done "..." [--thread REF] [--tag T ...] [--goal G] [--use-gpu]
                                       REF is <adapter>:<id> (discord:<thread id>); an empty or malformed REF is refused
  set-thread <key> <adapter>:<id>      point an open lane at another work thread
  done-set <key> --done "<signals>" --reason "<why>"
                                       change an open lane's Done line when its plan changed after launch: the new line is
                                       checked like launch's and read once now (SIGNAL OK/NOT lines, DONE_SET <key> live k/n);
                                       the earlier line stays in the lane's doneChanges, the watch log gets DONE_SET, the
                                       brief's footer gets the new line and the lane is told. dori close and the watcher then
                                       read the new line, and every signal still has to read back live
  set-gpu <key> on|off                 on: the lane's next session (restart) starts without launchEnv; off: with it
  launch-env <tmux-session>            env(1) arguments a restart of that session needs to start like dori opens it
                                       (NAME=VALUE for a lane, --unset=NAME for a --use-gpu lane or any other session;
                                       nothing without launchEnv); used by setups/discord-aoe/self-restart.sh
  sync   [--write]                     registry vs live panes; read-only unless --write; a SIGNALS line per open lane with a record
  boot                                 read-only check after a restart: Slack auth, vanished panes, journals, worklog and stale watches
  report <key> --kind milestone|blocker|question|halted|done --text TEXT
                                       append a durable reports.jsonl progress report and print its [REPORT] line
  checkpoint <key> --step ID --result TEXT --evidence PATH [--remote-effect RECEIPT]...
                                       record a finished step in <stateDir>/lane-state/<key>/checkpoints.jsonl (locked);
                                       the same step again with the same data is a no-op, with other data it is refused;
                                       one --remote-effect per receipt (a push, a merge), each recorded under one step only
  checkpoints <key>                    print the lane's finished steps (JSON); read them before resuming remote work
  caps <key> [--wall-minutes N|none] [--token-limit N|none] [--cost-limit N|none]
                                       print the lane's caps (supervision.defaults, then supervision.lanes.<key>, then its own);
                                       with flags, set its own (none: off). At a cap freshness tells the lead once (LANE_CAP);
                                       the lane is never stopped or told
  claim-done [<key>] --evidence TEXT [--posted ID|LINK] [--rollover-outcome TEXT [--rollover-unresolved]]
                                       key defaults to the lane registered for this pane (its own session: $HC_TERMINAL_ID,
                                       else $HERDR_PANE_ID, else its tmux session). The close posts nothing in the work thread
                                       (owner Q749; an old --summary or --post-summary is SUMMARY_IGNORED): what the owner
                                       should know the lane posts there itself with dori thread reply. Its post there in the
                                       last 30 minutes, or the message --posted names, is kept as the claim's result post.
                                       A lane moved to a new session at
                                       rung 4 of the stuck ladder gives --rollover-outcome: one line on what it did
                                       differently after the move (--rollover-unresolved: the move did not solve it); without
                                       it the claim is ROLLOVER_OUTCOME_MISSING, exit 2, nothing recorded
  object-done <key> --reason TEXT [--reason TEXT ...]
  pause  <key> <reason>                park a lane that waits on a human: no freshness nudge or post, STUCK or DEAD_PANE
                                       for it, and a done claim does not close it; the reason goes in its history.
                                       With aoe it first pauses the omo goal of the lane's session (/goal pause, read back:
                                       GOAL_PAUSED or GOAL_SKIPPED); PAUSE_UNVERIFIED, exit 3, lane unchanged, if not confirmed
  resume <key>                         back to the status it had before the pause, and /goal resume for a goal the pause
                                       paused (RESUME_UNVERIFIED, exit 3, still paused, if not confirmed)
`;

export const USAGE = USAGE_START + USAGE_MIDDLE + USAGE_END;
