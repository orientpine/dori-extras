// Loads dvc.env (this install's hosts, paths and channels) into process.env; values already set win.
// Import it before anything that reads process.env at load time.
import { readFileSync } from 'node:fs';

for (const line of readFileSync(new URL('./dvc.env', import.meta.url), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
}
