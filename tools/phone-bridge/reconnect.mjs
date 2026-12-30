// How long bot.mjs waits before it connects to the voice server again. Each try is one SSH login on the voice server's
// host (relay.mjs), and a server that is switched off was tried every 2 s, 43,200 logins a day. A restart of the server
// (up to 30 tries, one minute) keeps the 2 s pace; after that the wait doubles up to 60 s. ready() starts over.
const PACE_MS = 2000;
const TRIES_AT_PACE = 30;
const MAX_MS = 60_000;

export function reconnectWaits() {
  let tries = 0;
  return {
    ready() { tries = 0; },
    next() {
      tries++;
      return tries <= TRIES_AT_PACE ? PACE_MS : Math.min(PACE_MS * 2 ** (tries - TRIES_AT_PACE), MAX_MS);
    },
  };
}
