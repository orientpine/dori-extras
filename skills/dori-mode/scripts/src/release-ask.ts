const MENTIONS = /릴리[스즈]|\brelease/i;

// Why dori ask may not post this card, or undefined. `where` (discord.releaseAsk) names the way a release is asked on this
// host; empty: dori ask may ask it itself (--release-ask). A release can be asked in endless wordings, so the wording is not
// judged: a card that mentions one says it asks for no approval (--not-release) or is not posted.
export const releaseAskProblem = (words: readonly string[], flag: { readonly releaseAsk: boolean; readonly notRelease: boolean }, where: string): string | undefined => {
  if (!where.trim() || !(flag.releaseAsk || (!flag.notRelease && words.some((w) => MENTIONS.test(w))))) return undefined;
  return `a release is asked only through: ${where.trim()}${flag.releaseAsk ? "" : "; a card that only mentions one: add --not-release"}`;
};
