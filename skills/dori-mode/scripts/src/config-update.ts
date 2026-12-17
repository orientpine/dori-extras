const isArgv = (value: unknown): boolean => Array.isArray(value) && typeof value[0] === "string" && value[0] !== "" && value.every((part) => typeof part === "string");

// update.services and update.follow[].services: each restarts one systemd unit or one hc terminal (label=value)
export const servicesProblem = (value: unknown, where: string): string | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return `${where} must be a list of {unit | terminal, paths?, log?, ready?}`;
  for (const [i, entry] of value.entries()) {
    const s: Record<string, unknown> = entry !== null && typeof entry === "object" ? entry : {};
    const unit = typeof s["unit"] === "string" && s["unit"] !== "";
    const terminal = typeof s["terminal"] === "string" && /^[\w.-]+=\S+$/.test(s["terminal"]);
    if (unit === terminal) return `${where}[${i}] needs exactly one of unit (a systemd user unit) or terminal (an hc label, e.g. dori.role=duty-loop)`;
    // a terminal restart is ready when the same argv runs again under a new pid: it reads no log
    if (terminal && (s["log"] !== undefined || s["ready"] !== undefined)) return `${where}[${i}] is a terminal: log and ready are for a unit only`;
    const paths = s["paths"];
    if (paths !== undefined && !(Array.isArray(paths) && paths.every((p) => typeof p === "string"))) return `${where}[${i}].paths must be a list of path prefixes`;
  }
  return undefined;
};

export const followProblem = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return "update.follow must be a list of {repo, check, branch?, checkTimeoutSec?, services?}";
  for (const [i, entry] of value.entries()) {
    const f: Record<string, unknown> = entry !== null && typeof entry === "object" ? entry : {};
    if (typeof f["repo"] !== "string" || f["repo"] === "") return `update.follow[${i}].repo must be a clone path`;
    if (f["branch"] !== undefined && (typeof f["branch"] !== "string" || f["branch"].trim() === "")) return `update.follow[${i}].branch must be a branch name`;
    const check = f["check"];
    // a missing or empty check is not refused here: loadConfig warns and leaves that entry out (one config error would stop
    // every command, the update that would alert included)
    if (check !== undefined && !(Array.isArray(check) && check.every(isArgv))) return `update.follow[${i}].check must be a list of argv lists, e.g. [["bun", "run", "ci"]]`;
    const timeout = f["checkTimeoutSec"];
    if (timeout !== undefined && !(typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0)) return `update.follow[${i}].checkTimeoutSec must be a number of seconds above 0`;
    const bad = servicesProblem(f["services"], `update.follow[${i}].services`);
    if (bad) return bad;
  }
  return undefined;
};
