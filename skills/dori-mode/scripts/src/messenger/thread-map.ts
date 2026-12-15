import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// standing: the thread a kind of work always lives in (dori thread set <ref> standing); closing its last lane leaves it
// open, not done, its name wears the standing mark (optionally a short code) through every status event, and it ends with
// dori thread set <ref> unstanding (standing false) or a forced done mark (which drops the entry)
export type ThreadEntry = { readonly session: string | null; readonly title: string; readonly standing?: boolean; readonly mark?: string };
export type ThreadMap = Record<string, ThreadEntry>;

export const threads = (dir: string): ThreadMap => {
  const file = join(dir, "threads.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
};

const save = (dir: string, all: ThreadMap): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "threads.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
  renameSync(tmp, file);
};

export const mapThread = (dir: string, id: string, session: string | null, title?: string): void => {
  const all = threads(dir);
  all[id] = { ...all[id], session, title: title ?? all[id]?.title ?? "" };
  save(dir, all);
};

// Return whether to refresh the name, even for a repeat (the previous rename may have failed).
export const markThread = (dir: string, id: string, mark: string | undefined): boolean => {
  const all = threads(dir);
  const entry = all[id];
  if (entry?.mark !== mark) {
    const { mark: _old, ...rest } = entry ?? { session: null, title: "" };
    all[id] = mark === undefined ? rest : { ...rest, mark };
    save(dir, all);
  }
  return entry?.standing === true;
};

export const standThread = (dir: string, id: string): void => {
  const all = threads(dir);
  all[id] = { session: null, title: "", ...all[id], standing: true };
  save(dir, all);
};

// standing false: it was standing and was released, so every later rename takes its 📌 off (a rename that failed does
// not lose that); a done mark drops the entry. Resolves whether the thread was standing.
export const unstandThread = (dir: string, id: string): boolean => {
  const all = threads(dir);
  const entry = all[id];
  if (!entry?.standing) return false;
  all[id] = { ...entry, standing: false };
  save(dir, all);
  return true;
};

export const dropThread = (dir: string, id: string): void => {
  const all = threads(dir);
  if (!all[id]) return;
  delete all[id];
  save(dir, all);
};
