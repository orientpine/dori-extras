import { readFileSync, rmSync, writeFileSync } from "node:fs";

export const takeLock = (file: string, alive: (pid: number) => boolean, at: string, what: string): string | undefined => {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify({ pid: process.pid, at }), { flag: "wx" });
      return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const held = (() => {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as { pid?: number; at?: string };
      } catch {
        return {};
      }
    })();
    if (held.pid && alive(held.pid)) return `another ${what} is running (pid ${held.pid}, started ${held.at ?? "?"}); ${file}`;
    rmSync(file, { force: true });
  }
  return `could not take the ${what} lock ${file}`;
};
