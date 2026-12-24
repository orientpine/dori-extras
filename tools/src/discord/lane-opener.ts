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
  /** The title the lead wrote on the `Thread: new` line. Without one no thread is opened and the lead is told. */
  readonly name?: string;
  /** First message of a new thread (reviewed imports only). */
  readonly line?: string;
  readonly link?: string;
  /** `Thread: <id>` from the brief: post into that thread instead of opening one. */
  readonly thread?: string;
  /** Brief title and goal, used only to find a related thread; never sent to Discord. */
  readonly topic?: string;
  /** Hash of the brief, so the lead hears about an untitled one once per edit. */
  readonly digest?: string;
};

/** Fixed names this tool gave threads before 2026-12-24. They say nothing about the work: never a title, never a match. */
export const placeholder = (name: string): boolean =>
  /^(?:[✅🔄🔔⏳]\s*)?(?:(?:재정|회사|개인) 일: ?)?(?:재정 업무 확인|회사 업무 정리|개인 업무 정리|새 작업)$/u.test(name);

function clean(value: string, max: number): string {
  return [...value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim()].slice(0, max).join("");
}

/** Brief text only finds a related thread; nothing from it is published, so a private brief cannot leak into a name. */
export function fromBrief(key: string, brief: string): Opener {
  const name = clean(/^[ \t]*Thread:[ \t]*new[ \t]+(\S.*)$/im.exec(brief)?.[1] ?? "", 90);
  const title = /^\s*#(?!#)[ \t]+(.+)$/m.exec(brief)?.[1]?.trim() ?? "";
  const goal = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?(?:\[목표\]|목표)(?:\*\*)?[ \t]*[:：]?[ \t]*(?:\*\*)?[ \t]*(.*)$/m.exec(brief);
  const next = goal && brief.slice((goal.index ?? 0) + goal[0].length)
    .split(/\r?\n/).find(line => line.trim());
  const paragraph = goal?.[1]?.trim() || (next && !/^#/.test(next.trim()) ? next.trim() : "");
  const thread = /^[ \t]*Thread:[ \t]*(?:<#)?(\d{17,20})>?[ \t]*$/im.exec(brief)?.[1];
  return {
    keys: [key],
    ...(name && !placeholder(name) ? { name } : {}),
    ...(thread ? { thread } : {}),
    topic: `${key}\n${title}\n${paragraph}`.replace(/https?:\/\/\S+/gi, " "),
  };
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
