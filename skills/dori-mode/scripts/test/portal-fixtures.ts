import type { Query, Source } from "../../setups/moodori-vpn-keep/portal-read.ts";

// Fictional data only. None of these may appear in any answer or probe unless
// the query asked for that title.
export const SECRET = { person: "Fiction Person", other: "Other Person", body: "confidential body text", project: "PRJ2026000017", label: "label-ongoing" };
export const iris = "https://iris.example.invalid/list";
export const board = "https://intra.example.invalid/board";
export const edu = "https://intra.example.invalid/edu";

export const sources: Record<string, Source> = {
  iris: { url: iris, mode: "nexacro", dataset: ["mainframe", "form", "ds_pjt"], total: ["mainframe", "form", "cnt"], key: "PJT",
    owner: { column: "OWN", value: SECRET.person },
    columns: { title: "NM", start: "PRD", end: "PRD", evaluation: "EVL", budget: "BDG", report: "RPT" },
    mapping: { [SECRET.label]: "in_progress", "approved-label": "accepted", "not-yet": "not_started" } },
  board: { url: board, mode: "table", table: 0, skip: 1, cols: 4, columns: { title: 1, date: 3 }, empty: "no results" },
  education: { url: edu, mode: "table", table: 0, skip: 1, cols: 6, key: 0, owner: { column: 5, value: SECRET.person },
    columns: { required_hours: 1, done_hours: 2, state: 3, due: 4 }, mapping: { [SECRET.label]: "in_progress" } },
};
export const ask = (q: Partial<Query>): Query => ({ request: "portal.company.lookup", source: "board", kind: "list", owner_text: "fictional ask", limit: 20, ...q });
export const irisQ: Query = { request: "portal.iris.lookup", source: "iris", kind: "record", owner_text: "fictional ask", key: SECRET.project,
  fields: ["title", "start", "end", "evaluation", "budget", "report"] };
export const eduQ = ask({ source: "education", kind: "record", key: "Mandatory safety 2026", fields: ["required_hours", "done_hours", "state", "due"] });
