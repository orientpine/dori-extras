const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Where a heading stands as a line of its own (a brief that quotes the heading inside a field does not start that section).
export const headingAt = (text: string, heading: string): number => {
  const m = new RegExp(`(?:^|\\n)${escapeRe(heading)}[ \\t]*(?=\\n|$)`).exec(text);
  return m ? m.index + (m[0].startsWith("\n") ? 1 : 0) : -1;
};

// The sections dori launch writes after the lead's text (the repo's lessons, past signals, the tree, the footer): none of it
// is the owner's or the lead's words, and a brief launched again gets them fresh, not a second copy of the old ones.
const GENERATED_SECTION = /\n## (?:Lessons for every lane|Lessons for this repo|Past signals|Hypothesis tree|Lane footer) \(written by dori launch\)/;

// The two sections a launch before owner Q738 (2026-12-04) put into a brief from the directive ledger, removed with it
// (owner Q745): a brief written then still carries them, and they are not the lead's words.
const LEGACY_HEADINGS = ["## 형 지침 (지침 장부에서 dori launch가 넣음)", "## 추가 지침(리드, launch 뒤)"];

// The lead's text of a brief: what dori launch appended and the legacy ledger sections are cut.
export const leadText = (brief: string): string => {
  let own = brief.split(GENERATED_SECTION)[0] ?? brief;
  for (const heading of LEGACY_HEADINGS) {
    const at = headingAt(own, heading);
    if (at < 0) continue;
    const rest = own.slice(at + heading.length);
    const next = rest.search(/\n## /);
    own = own.slice(0, at) + (next < 0 ? "" : rest.slice(next));
  }
  return own;
};
