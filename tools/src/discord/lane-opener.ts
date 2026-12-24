import { object } from "../bridge/config.ts";

export const laneKey = (key: string): boolean => /^[a-z0-9][a-z0-9_-]{0,79}$/.test(key);
export const openStatus = (status: unknown): boolean =>
  status === "working" || status === "waiting" || status === "ready" || status === "paused";

/**
 * A lane gets a thread only when its brief asks: `Thread: <thread id>` binds that thread, `Thread: new [title]` finds a
 * related thread or opens one. No Thread line, `Thread: none`, `Thread: channel` or `Thread: <lane channel id>` keeps the
 * lane off Discord: no thread, no opener. It reports to the lead, who answers in the channel itself.
 */
export function threadless(brief: string, channel?: string): boolean {
  const lines = [...brief.matchAll(/^[ \t]*Thread:[ \t]*(?:(new)[ \t]+.*|(\S+)[ \t]*)$/gim)]
    .map(([, titled, value]) => (titled ?? value)?.toLowerCase().replace(/^<#(\d+)>$/, "$1"));
  if (lines.some(line => line === "none" || line === "channel" || (!!channel && line === channel))) return true;
  return !lines.some(line => line === "new" || /^\d{17,20}$/.test(line ?? ""));
}

export type Opener = {
  readonly keys: readonly string[];
  /** The work's real title. Without one no thread is opened and the lead is told. */
  readonly name?: string;
  /** First message of a new thread; without one nothing is posted. */
  readonly line?: string;
  readonly link?: string;
  /** `Thread: <id>` from the brief: post into that thread instead of opening one. */
  readonly thread?: string;
  /** Brief title and goal, used only to find a related thread; never sent to Discord. */
  readonly topic?: string;
  /** Hash of the brief, so the lead hears about an untitled one once per edit. */
  readonly digest?: string;
};

/** Text taken from a brief by rule is not published when it matches; the lead's own `Thread: new <title>` is. */
const confidential = new RegExp([
  "finance|pension|valuation|bank|payment|payroll|재정|연금|금융|투자|계좌|지급|비용|금액|세금",
  "company|business|client|portal|isd-update|회사|고객|거래처|사내|포털|기밀|업무 메일",
  "private|personal|family|password|secret|credential|token|e-?mail|개인|가족|사적|비공개|비밀|메일|전화번호|주소|진료|\\S+@\\S+",
].join("|"), "i");

/** A label anywhere in the heading or goal keeps all of it private, not only the sentence that holds the label. */
const labelled = /비공개|기밀|confidential|(?<!\p{L})(?:회사|재정|개인|private)(?!\p{L})/iu;

/** Fixed names this tool gave threads before 2026-12-24. They say nothing about the work: never a title, never a match. */
export const placeholder = (name: string): boolean =>
  /^(?:[✅🔄🔔⏳]\s*)?(?:(?:재정|회사|개인) 일: ?)?(?:재정 업무 확인|회사 업무 정리|개인 업무 정리|새 작업)$/u.test(name);

function clean(value: string, max: number): string {
  return [...value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, max).join("");
}

/** For the confidentiality checks: stops at Korean text, so a label glued to a link still counts. */
const link = /<?https?:\/\/[^\s<>()"'`,\u0080-\uffff]+>?/gi;

/** Brief text without links and file paths, or the brackets that hold them. */
function prose(value: string): string {
  return value.replace(/\([^()]*(?:https?:\/\/|[~/][\w.-]*\/)[^()]*\)/gi, "")
    .replace(/<?https?:\/\/[^\s<>()"'`,]+>?/gi, "").replace(/(^|[\s`"'“‘([<:=,])(?:~\/|\/[\w.-]+\/)[^\s`"'”’)\]>]*/g, "$1")
    .replace(/``|""|''|“”|‘’|\(\)|\[\]|<>/g, "").trim();
}

/** `목표:`, `[목표]`, `**목표**` or `목표 (note)`; not a line that only starts with the word, like `목표 시점은`. */
const marker = String.raw`(?:\*\*)?(?:\[목표\]|목표(?=\*\*|[ \t]*(?:[(:：]|$)))(?:\*\*)?`;
const headingLine = new RegExp(String.raw`^\s*#(?!#)(?![ \t]*${marker})[ \t]+(.+)$`, "m");
/** Group 1 is a note on the marker, `목표 (비공개)`: checked, never part of a name. */
const goalLine = new RegExp(String.raw`^[ \t]*(?:#{1,6}[ \t]+)?${marker}[ \t]*(\([^()\n]*\))?(?:\*\*)?[ \t]*[:：]?[ \t]*(?:\*\*)?[ \t]*(.*)$`, "m");

export function fromBrief(key: string, brief: string): Opener {
  const given = prose(/^[ \t]*Thread:[ \t]*new[ \t]+(\S.*)$/im.exec(brief)?.[1] ?? "");
  const heading = headingLine.exec(brief)?.[1] ?? "";
  const title = prose(heading);
  const goal = goalLine.exec(brief);
  const lines = goal ? [goal[2] ?? "", ...brief.slice(goal.index + goal[0].length).split(/\r?\n/)] : [];
  // The first goal line that says something once its links are gone.
  const chosen = lines.findIndex(line => prose(line));
  // The goal ends at a heading or, after that line, at a `[section]` marker; `[비공개]` and `[text](link)` are part of it.
  const end = lines.findIndex((line, i) => {
    const section = /^\s*\[([^\]]*)\](?!\()/.exec(line)?.[1];
    return i > 0 && (/^\s*#/.test(line) || i > chosen && section !== undefined && !labelled.test(section));
  });
  const section = lines.slice(0, end < 0 ? undefined : end);
  const paragraph = prose(section[chosen] ?? "");
  // `형 지시: "..."`: the owner's own words are the goal.
  const request = /^[^"“:：]{0,40}[:：]\s*["“]([^"”]+)/u.exec(paragraph)?.[1]?.trim() || paragraph;
  const sentence = /^(.*?[.!?。！？])(?:\s|$)/u.exec(request)?.[1] ?? request;

  const thread = /^[ \t]*Thread:[ \t]*(?:<#)?(\d{17,20})>?[ \t]*$/im.exec(brief)?.[1];
  const route = { ...(thread ? { thread } : {}), topic: `${key}\n${given}\n${title}\n${paragraph}` };
  // Read as written, only links removed: brackets, paths and words before a quote still count. A label counts anywhere in
  // the heading or goal; a confidential word in the key, the heading, or the goal up to the end of its first sentence.
  // Either withholds both.
  const source = [goal?.[1] ?? "", ...section].join("\n").replace(link, "");
  const subject = heading.replace(link, "");
  const at = source.lastIndexOf(sentence);
  const withheld = labelled.test(`${subject}\n${source}`) ||
    confidential.test(`${key}\n${subject}\n${at < 0 ? source : source.slice(0, at + sentence.length)}`);
  const name = clean(given || (withheld ? "" : title || sentence), 90);
  if (!name || placeholder(name)) return { keys: [key], ...route };
  const summary = withheld ? "" : clean(sentence, 400);
  const line = given || title ? summary && `${name} — ${summary}` : summary;
  return { keys: [key], name, ...(line ? { line } : {}), ...route };
}

export function parseOpeners(raw: unknown): Opener[] {
  if (!Array.isArray(raw)) throw new Error("invalid opener list");
  const used = new Set<string>();
  return raw.map(entry => {
    const { keys, name, line, link } = object(entry) ?? {};
    if (!Array.isArray(keys) || !keys.length || !keys.every((key): key is string =>
      typeof key === "string" && laneKey(key) && !used.has(key) && !!used.add(key)) ||
      typeof name !== "string" || !name || name !== clean(name, 90) ||
      typeof line !== "string" || !line || line !== clean(line, 600) || /https?:\/\//i.test(line) ||
      (link !== undefined && (typeof link !== "string" || !/^https:\/\/discord\.com\/channels\/\d{15,20}\/\d{15,20}(?:\/\d{15,20})?$/.test(link)))) {
      throw new Error("invalid reviewed opener");
    }
    return { keys, name, line, link };
  });
}
