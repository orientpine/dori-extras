const generic = new Set([
  "업무", "확인", "정리", "작업", "새", "일", "레인", "시작", "진행",
  "lane", "dori", "work", "task", "new", "the", "and", "for", "with",
]);

export function terms(text: string): Set<string> {
  return new Set(text.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter(word => [...word].length >= 2 && !generic.has(word) && !/^\p{N}+$/u.test(word)));
}

// Korean attaches particles to the word ("연금을"), so a Hangul word also matches its own prefix.
const same = (a: string, b: string): boolean =>
  a === b || /^\p{Script=Hangul}/u.test(a) && /^\p{Script=Hangul}/u.test(b) && (a.startsWith(b) || b.startsWith(a));

/**
 * Share of the thread's words found in the lane's words (0..1). It is 0 unless at least
 * two words are shared, so one common word never links a lane to a thread.
 */
export function overlap(lane: ReadonlySet<string>, thread: ReadonlySet<string>): number {
  if (!thread.size) return 0;
  const words = [...lane];
  let shared = 0;
  for (const word of thread) if (words.some(other => same(word, other))) shared++;
  return shared >= 2 ? shared / thread.size : 0;
}

export const RELATED = 0.5;
