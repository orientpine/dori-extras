import { ownerProse } from "./owner-text-warning.ts";

// Old name -> what to write instead (discord.retiredNames).
export type RetiredNames = Readonly<Record<string, string>>;

export const retiredNamesValid = (names: unknown): names is RetiredNames =>
  typeof names === "object" && names !== null && !Array.isArray(names) && Object.entries(names).every(([old, now]) => old.trim() !== "" && typeof now === "string" && now.trim() !== "");

// The retired names in this Dori's own words, each with its replacement ("유돌 → 짱돌, yoodori-gate → 문지기"), or undefined.
// Quotes, code, links and paths are not its words (ownerProse). A name starts a word (지금돌아 has no 금돌) and may carry a
// Korean particle (유돌이, yoodori가); a longer listed name wins over one inside it (yoodori-gate over yoodori).
export const retiredNameProblem = (text: string, names: RetiredNames): string | undefined => {
  const now = new Map(Object.entries(names).map(([old, name]) => [old.toLowerCase(), name]));
  if (!now.size) return undefined;
  const any = [...now.keys()].sort((a, b) => b.length - a.length).map((old) => old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const found = new Set([...ownerProse(text).matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])(?:${any})(?![A-Za-z0-9])`, "giu"))].map((m) => m[0].toLowerCase()));
  return found.size ? [...found].map((old) => `${old} → ${now.get(old)}`).join(", ") : undefined;
};
