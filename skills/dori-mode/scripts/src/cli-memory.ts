// dori memory and dori send --draft: notes linked to their evidence, written only after the reply they back is delivered.
// Port of upstream https://github.com/sisyphuslabs/dori-superagent/pull/354 (commit 6fe0eca), fitted to extras' send:
// the draft is claimed inside sendOnce's post, so a SEND_DUPLICATE (nothing posted) leaves it staged.
import type { Cli, Command } from "./cli-context.ts";
import { die } from "./cli-context.ts";
import { Memory } from "./memory-store.ts";
import type { Sent, SendOnceResult } from "./send-dedupe.ts";
import { WorklogError } from "./worklog.ts";

const PLATFORMS = ["slack", "discord", "telegram"];
const OPERATIONS = ["list", "show", "history", "stage", "status", "discard", "recover"];

const open = (cli: Cli, platform: string, to = cli.need("to"), thread = cli.flags.values.thread === undefined ? "" : cli.need("thread")): Memory => {
  if (!PLATFORMS.includes(platform)) die("memory needs slack, discord or telegram");
  return new Memory(cli.config.stateDir, platform, to, thread);
};

const memoryCommand: Command = async (cli) => {
  const { key, flags, need, opt, textOrFile } = cli;
  if (!OPERATIONS.includes(key ?? "")) die("memory needs list, show, history, stage, status, discard or recover");
  const platform = flags.positionals[1] ?? die("memory needs an operation and a platform");
  if (flags.positionals.length !== 2) die("unexpected memory arguments");
  const store = open(cli, platform);
  try {
    switch (key) {
      case "list":
        console.log(JSON.stringify(store.read("")));
        break;
      case "show": {
        const rev = Number(opt("revision") ?? 0);
        if (!Number.isSafeInteger(rev) || rev < 0) die("invalid revision");
        console.log(JSON.stringify(store.read(need("title"), rev)));
        break;
      }
      case "history":
        console.log(JSON.stringify(store.history(need("title"))));
        break;
      case "stage":
        console.log(JSON.stringify(store.stage(need("changes"), await textOrFile(opt("text"), "memory stage needs --text REPLY or --text-file FILE"))));
        break;
      case "status":
        console.log(JSON.stringify(store.status(need("draft"))));
        break;
      case "discard":
        console.log(JSON.stringify(store.discard(need("draft"))));
        break;
      case "recover":
        console.log(JSON.stringify(store.settle(need("draft"))));
        break;
    }
  } finally {
    store.close();
  }
};

// send --draft ID: send() is sendOnce around post. The draft is claimed (bound text, fresh evidence) right before the
// post goes out; a post that throws, or answers no receipt, leaves it sending: check the destination, then `memory
// recover` or `memory status`, never send again. A delivered post settles every note of the draft together.
export const deliverDraft = async (cli: Cli, platform: string, to: string, thread: string | undefined, text: string, send: (post: (p: () => Promise<Sent>) => () => Promise<Sent>) => Promise<SendOnceResult>): Promise<SendOnceResult> => {
  if (cli.flags.values.draft === undefined) return send((p) => p);
  const id = cli.need("draft");
  const store = open(cli, platform, to, thread ?? "");
  try {
    let claimed = false;
    const r = await send((p) => async () => {
      store.claim(id, text);
      claimed = true;
      return p();
    }).catch((e: unknown) => {
      if (claimed) throw new WorklogError(`delivery uncertain (${(e instanceof Error ? e.message : String(e)).slice(0, 200)}); check the destination before taking further action`);
      throw e;
    });
    if (r.duplicate) return r;
    const valid = platform === "slack" ? /^\d+\.\d+$/ : /^[1-9]\d*$/;
    if (!valid.test(r.id)) die(`MEMORY ${id} delivery uncertain (no receipt); check the destination before taking further action`);
    try {
      store.acknowledge(id, r.id);
      const result = store.settle(id);
      console.error("MEMORY", id, result.state, result.reason ?? "");
    } catch {
      console.error("MEMORY", id, "check delivery status and recover locally; do not resend");
    }
    return r;
  } finally {
    store.close();
  }
};

export const memoryCommands: Readonly<Record<string, Command>> = {
  memory: memoryCommand,
};
