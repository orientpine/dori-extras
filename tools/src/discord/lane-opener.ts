import { object } from "../bridge/config.ts";

export const laneKey = (key: string): boolean => /^[a-z0-9][a-z0-9_-]{0,79}$/.test(key);
export const openStatus = (status: unknown): boolean =>
  status === "working" || status === "waiting" || status === "ready" || status === "paused";

/**
 * A lane gets a thread only when its brief asks: `Thread: <thread id>` binds that thread, `Thread: new` finds a related
 * thread or opens one. No Thread line, `Thread: none`, `Thread: channel` or `Thread: <lane channel id>` keeps the lane
 * off Discord: no thread, no opener. It reports to the lead, who answers in the channel itself.
 */
export function threadless(brief: string, channel?: string): boolean {
  const lines = [...brief.matchAll(/^[ \t]*Thread:[ \t]*(\S+)[ \t]*$/gim)]
    .map(([, value]) => value?.toLowerCase().replace(/^<#(\d+)>$/, "$1"));
  if (lines.some(line => line === "none" || line === "channel" || (!!channel && line === channel))) return true;
  return !lines.some(line => line === "new" || /^\d{17,20}$/.test(line ?? ""));
}

export type Opener = {
  readonly keys: readonly string[];
  readonly name: string;
  readonly line: string;
  readonly link?: string;
  /** `Thread: <id>` from the brief: post into that thread instead of opening one. */
  readonly thread?: string;
  /** Raw brief title and goal, used only to find a related thread; never sent to Discord. */
  readonly topic?: string;
  /** Category opener: never matched automatically, only a `Thread:` line or a new thread. */
  readonly sensitive?: boolean;
};

const categories = [
  [/finance|pension|valuation|bank|payment|payroll|재정|연금|금융|투자|계좌|지급|비용|금액|세금/i, "재정 업무 확인"],
  [/company|business|client|portal|isd-update|회사|고객|거래처|사내|포털|기밀|업무 메일/i, "회사 업무 정리"],
  [/private|personal|family|password|secret|credential|token|e-?mail|개인|가족|사적|비공개|비밀|메일|비밀번호|전화번호|주소|진료|[^\s]+@[^\s]+|https?:\/\//i, "개인 업무 정리"],
] as const;

export const categoryNames: ReadonlySet<string> = new Set(categories.map(category => category[1]));

function clean(value: string, max: number): string {
  return [...value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, max).join("");
}

export function fromBrief(key: string, brief: string): Opener {
  const title = /^\s*#(?!#)[ \t]+(.+)$/m.exec(brief)?.[1]?.trim() ?? "";
  const goal = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:\[목표\]|목표)(?:\*\*)?[ \t]*[:：]?[ \t]*(?:\*\*)?[ \t]*(.*)$/m.exec(brief);
  const next = goal && brief.slice((goal.index ?? 0) + goal[0].length)
    .split(/\r?\n/).find(line => line.trim());
  const paragraph = goal?.[1]?.trim() || (next && !/^#/.test(next.trim()) ? next.trim() : "");
  const sentence = /^(.*?[.!?。！？])(?:\s|$)/u.exec(paragraph)?.[1] ?? paragraph;

  // Classify before truncation. Never use source text for a sensitive opener, including its thread title.
  const topic = `${key}\n${title}\n${paragraph}`;
  const thread = /^[ \t]*Thread:[ \t]*(?:<#)?(\d{17,20})>?[ \t]*$/im.exec(brief)?.[1];
  const route = thread ? { thread, topic } : { topic };
  const category = categories.find(([pattern]) => pattern.test(topic));
  // A category opener is never posted (lane-threads); its line is only the generic thread name.
  if (category) return { keys: [key], name: category[1], line: category[1], sensitive: true, ...route };
  const name = clean(title || sentence, 90) || "새 작업";
  const summary = clean(sentence, 400);
  return { keys: [key], name, line: title ? `${name} — ${summary || "작업을 시작해."}` : summary || name, ...route };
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
