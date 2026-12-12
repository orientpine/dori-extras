const SECRET = [
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{12,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{12,}/g,
  /\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(password|passwd|passphrase|secret|token|api[_-]?key|client[_-]?secret|authorization)(\s*[:=]\s*|\s+)("[^"]*"|'[^']*'|\S+)/gi,
  /[A-Za-z0-9+/_-]{40,}={0,2}/g,
];
export const scrubSecrets = (text: string): string =>
  SECRET.reduce((s, re) => s.replace(re, (m, k?: string, sep?: string) => (typeof k === "string" && typeof sep === "string" && /[a-z]/i.test(k) && m.startsWith(k) ? `${k}${sep}[masked]` : "[masked]")), text);
