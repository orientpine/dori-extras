// A question card that asks the owner to approve a release: its question asks it, or one of its options is the approval.
// "Can this go in the next release?" and "the release card moved" are not (they decide something else).
const ASKS = /릴리[스즈](?:를|을|까지)?\s*(?:진행\s*)?(?:할까|해도|해\s*(?:줄|볼)까|하면\s*될까)|\brelease\b(?:[^.?!\n]|\.(?=\d))*\bnow\s*\?/i;
const APPROVES = /^(?:응,?\s*)?(?:지금\s*)?(?:(?:둘 다\s*)?머지(?:하고\s*|\s*[·,/]\s*))?릴리[스즈](?=해|하고|만|\s*\(|\s*$)|^(?:yes,?\s*)?release(?:\s+(?:it|now))*\s*(?:\(|$)/i;
// "릴리스만 보류", "릴리스 (나중에)": the option puts the release off.
const DEFERS = /보류|나중|안\s*함|빼고|미루|\blater\b|\bhold\b/i;

// Why dori ask may not post this card, or undefined. `where` (discord.releaseAsk) names the way a release is asked on this
// host; empty: dori ask may ask it itself (--release-ask).
export const releaseAskProblem = (question: string, options: readonly string[], releaseAsk: boolean, where: string): string | undefined =>
  where.trim() && (releaseAsk || ASKS.test(question) || options.some((o) => APPROVES.test(o.trim()) && !DEFERS.test(o))) ? `a release is asked only through: ${where.trim()}` : undefined;
