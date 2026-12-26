import { CardError } from "./store.ts";

/** Close an answered fork card in dori's own question store, whose open cards keep their thread's waiting mark. */
export type Settle = (id: string, answer: string) => Promise<void>;

const doriCli = new URL("../../../skills/dori-mode/scripts/src/cli.ts", import.meta.url).pathname;

/** `dori resolve` is that store's one writer: it logs the answer, forgets the question and re-marks the thread. */
export const resolveInDori = (run = Bun.spawn): Settle => async (id, answer) => {
  const code = await run(["bun", doriCli, "resolve", id, `--answer=${answer}`], { stdout: "ignore", stderr: "ignore" }).exited;
  if (code !== 0) throw new CardError(`dori resolve exited ${code}`);
};
