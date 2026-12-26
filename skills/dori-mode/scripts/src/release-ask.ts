// A question card that asks the owner to approve a release: its question asks it, or one of its options is the approval.
// "Can this go in the next release?" and "the release card moved" are not (they decide something else).
const ASKS = /릴리[스즈]\s*할까|\brelease\b[^.?!\n]*\bnow\s*\?/i;
const APPROVES = /^(?:응,?\s*)?(?:지금\s*)?(?:(?:둘 다\s*)?머지\s*[·,/]\s*)?릴리[스즈](?=해|하고|만|\s*\(|\s*$)/;

// Why dori ask may not post this card, or undefined. `where` (discord.releaseAsk) names the way a release is asked on this
// host; empty: dori ask may ask it itself (--release-ask).
export const releaseAskProblem = (question: string, options: readonly string[], releaseAsk: boolean, where: string): string | undefined =>
  where.trim() && (releaseAsk || ASKS.test(question) || options.some((o) => APPROVES.test(o.trim()))) ? `a release is asked only through: ${where.trim()}` : undefined;
