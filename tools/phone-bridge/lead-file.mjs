// Files the lead leaves for the bridge (VC_KNOW_FILE, say-once, a ring-once request, rec-left) sit in a folder the lead's
// account can write. Each is opened without following a symlink and must be a regular file under a size cap, so a link to
// this account's own secrets is never read or written and a FIFO cannot block the event loop.
import { closeSync, constants, fstatSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';

const { O_RDONLY, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = constants;

export function readLeadFile(path, maxBytes) {
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || !(st.size <= maxBytes)) throw new Error('not a small regular file'); // no cap given: refused
    const buf = Buffer.alloc(st.size);
    return buf.subarray(0, readSync(fd, buf, 0, st.size, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// rec-left is counted down in place: the same checks, and the file must already be there
export function writeLeadFile(path, text) {
  const fd = openSync(path, O_WRONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('not a regular file');
    ftruncateSync(fd, 0);
    writeSync(fd, text, 0);
  } finally {
    closeSync(fd);
  }
}
