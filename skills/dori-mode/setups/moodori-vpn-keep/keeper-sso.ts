// keeper.sso: ZzangDori drives the keeper's signed-in Edge over CDP itself and, when that work meets the company
// sign-in page, asks the vault keeper for one SSO login through this request (run as dori-vault by vault-request, no
// argument). It asks once (vault-edge.ts askKeeperSso) and prints only the keeper's answer category; exit 0 only on ok.
// The keeper alone holds the ID, PW and OTP and keeps every rule (window, pause or stop, VPN up, SSO_GAP_MS, maxFails).

// ssoTurn's answers and askKeeperSso's own; anything else is unavailable
const ANSWERS = ["ok", "failed", "stopped", "vpn_unavailable", "outside_window", "too_soon", "timeout", "unavailable"];

export const keeperSso = (ask: () => Promise<string>): Promise<string> =>
  ask().then(a => (ANSWERS.includes(a) ? a : "unavailable"), () => "unavailable");

// vault-edge.ts is loaded only when asked, so a keeper tree without it (MIS v2.1 rolled back from a stage older than
// its keeper.sso guard) still gets a category answer, never a load failure.
export const askKeeper = async (): Promise<string> => {
  const { askKeeperSso, SSO_WAIT_MS } = await import("./vault-edge.ts");
  return askKeeperSso(ms => Bun.sleep(ms), SSO_WAIT_MS);
};

if (import.meta.main) {
  const answer = process.argv.length > 2 || process.geteuid?.() !== 994 ? "unavailable" : await keeperSso(askKeeper);
  console.log(answer);
  process.exitCode = answer === "ok" ? 0 : 2;
}
