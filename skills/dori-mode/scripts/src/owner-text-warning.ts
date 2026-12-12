import { realClock } from "./run.ts";
import { watchLog } from "./watch-log.ts";

// The author's own text, keeping time values and announcement headings while excluding quoted or executable material.
export const ownerText = (text: string): string => text
  .replace(/```[\s\S]*?(?:```|$)/g, " ")
  .replace(/`[^`\n]*`/g, " ")
  .replace(/"[^"\n]*"|“[^”\n]*”|'[^'\n]*'/g, " ")
  .split("\n").filter((line) => !/^\s*(?:>|[$#]\s|(?:bun|npm|npx|git|gh|dori|curl|ssh|env|python3?)\s)/.test(line)).join("\n")
  .replace(/https?:\/\/\S+/g, " ");

// Only the author's prose counts: code, quotations, links, identifiers and shell commands are not language evidence, nor
// are file names and paths (a post that only names its attachment), a number with its unit (7GB, 300px, 5s) or a zone
// or meridiem word (19:30 KST, 7 PM): a short answer made of those is not English prose (lead review of #544).
export const ownerProse = (text: string): string => ownerText(text)
  .replace(/(?<!\w)(?:\d{4}-\d{2}-\d{2}[T ])?\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?(?!\w)/g, " ")
  .replace(/(?:~|\.{1,2})?(?:\/[\w.-]+)+\/?|\b[\w-]+\/[\w./-]+|\b[\w-]+(?:\.[\w-]+)*\.[A-Za-z0-9]{1,8}\b/g, " ")
  .replace(/\b\d+(?:[.,:]\d+)*\s?(?:(?:[KMGT]i?B|B|px|pt|ms|s|sec|min|m|hr|h|d|fps|[kMG]?Hz|[kKMx])\b|%)|\b(?:KST|UTC|GMT|AM|PM)\b/g, " ")
  .replace(/<[@#][!&]?\d+>|(?:\b[\da-f]{7,40}\b)|\b[A-Z][A-Z0-9_]*_[A-Z0-9_]+\b|\b\d+\b/g, " ");

// Warn only for Korean owners, and only when some prose remains but none of it contains Hangul.
export const koreanOwnerProblem = (text: string, locale: string): string | undefined => {
  if (!locale.toLowerCase().startsWith("ko")) return undefined;
  const prose = ownerProse(text);
  return /\p{L}/u.test(prose) && !/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/.test(prose) ? "prose has no Hangul" : undefined;
};

// A check past its warning period refuses: the line says in Korean what was stopped, why and how to fix it, and goes to
// the watch log under the command's tag like a warning, so the refusals stay countable (2026-12-01 review, lane
// ledger-checks-promote). The caller ends the command before anything is sent.
export const textRefusal = (path: string, where: string, token: string, id: string, problem: string, fix: string): string => {
  const line = `${token} ${where}: ${problem} (directive ${id}; refused) - ${fix}; nothing was sent`;
  try {
    watchLog(path, realClock, { source: where.split(" ")[0] ?? where, line });
  } catch (e) {
    console.error(`${token} not written to the watch log ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return line;
};

// Warning-only rollout: preserve the send and its exit status, and record the same line under the command's tag.
export const textWarning = (path: string, where: string, token: string, id: string, problem: string): void => {
  const line = `${token} ${where}: ${problem} (directive ${id}; a warning for now, refusal to be reviewed on 2026-12-01)`;
  console.error(line);
  // a watch log that cannot be written must not stop the send this warning rides on: say so on stderr and go on
  try {
    watchLog(path, realClock, { source: where.split(" ")[0] ?? where, line });
  } catch (e) {
    console.error(`${token} not written to the watch log ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
};
