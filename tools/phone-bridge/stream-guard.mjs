// One KAT media stream per call id. A second signed connection for a call already on the line (one claiming his number while
// he is on a real call, say) gets no session of its own. A connection whose WebSocket handshake failed frees the id when its
// socket closes; a call id that had a session stays refused for USED_MS after that session ends, longer than a signature
// stays valid (300 s), so a replayed signed header set cannot open a second session however long the first call was.
const USED_MS = 600_000;

export function streamGuard({ now = Date.now } = {}) {
  const live = new Map(); // call id -> whether a session started on it
  const used = new Map(); // call id -> refused until
  return {
    admit(callId, sock) {
      const t = now();
      for (const [id, until] of used) if (until <= t) used.delete(id);
      if (!callId || sock.destroyed || live.has(callId) || used.has(callId)) return false; // a closed socket would never free the id
      live.set(callId, false);
      sock.once('close', () => {
        if (live.get(callId)) used.set(callId, now() + USED_MS);
        live.delete(callId);
      });
      return true;
    },
    started(callId) { if (live.has(callId)) live.set(callId, true); },
  };
}
