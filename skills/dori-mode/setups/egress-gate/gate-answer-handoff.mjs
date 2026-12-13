// Runs as the intake UID, never as the gate. Only dori-gate can open the systemd socket.
import { lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
try {
  const card = JSON.parse(await Bun.stdin.text());
  const check = Object.hasOwn(card, "check_qid");
  const id = check ? card.check_qid : card.id;
  if (typeof id !== "string" || !/^QG[1-9][0-9]{0,8}$/.test(id)) throw Error();
  const root = process.env.DORI_TOOLS_STATE;
  if (!root || !statSync(root).isDirectory()) throw Error();
  const dir = join(root, "fork-answers");
  const file = join(dir, `${id}.json`);
  if (check) {
    process.stdout.write(lstatSync(file, { throwIfNoEntry: false }) ? "USED\n" : "OK\n");
  } else {
    if (typeof card.answer !== "string") throw Error();
    const { handoffFromEnv } = await import(pathToFileURL(join(process.cwd(), "src/inbox/contract.ts")).href);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify(card)}\n`, { flag: "wx", mode: 0o600 });
    // HELD (the upstream send exits 3): it may already be in the lead's pane and must not be sent again, so the answer
    // counts as handed over; anything else that is not a delivery stays a private failure
    let status;
    try {
      status = await handoffFromEnv()(card.answer, "discord");
    } catch (e) {
      if (!/^send \w+ exited 3:/.test(String(e?.message))) throw e;
      status = "HELD";
    }
    if (!["QUEUED", "DELIVERED", "SHADOW", "HELD"].includes(status)) throw Error();
    process.stdout.write("OK\n");
  }
} catch {
  process.stdout.write("FAILED\n"); process.exitCode = 1; // never log the answer or upstream stderr
}
