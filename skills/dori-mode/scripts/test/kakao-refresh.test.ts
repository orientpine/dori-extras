import { expect, test } from "bun:test";
import { refreshLogin } from "../../setups/discord-aoe/kakao-core.ts";

// The watcher's refresh is the refresh the 2026-11-17 relogin used (kakao-relogin.ts refresh): the stored account's
// tokens through agent-messenger's refreshKakaoOAuthToken, saved back as the current account. It prints no token.
const sdk = (account: Record<string, unknown> | null, renew: () => Promise<{ accessToken: string; refreshToken: string }>) => {
  const store = { account, current: null as unknown, pendingCleared: false, refreshCalls: [] as unknown[] };
  class CredentialManager {
    getAccount = async () => store.account;
    setAccount = async (a: Record<string, unknown>) => {
      store.account = a;
    };
    setCurrentAccount = async (id: unknown) => {
      store.current = id;
    };
    clearPendingLogin = async () => {
      store.pendingCleared = true;
    };
  }
  const refreshKakaoOAuthToken = (input: unknown) => {
    store.refreshCalls.push(input);
    return renew();
  };
  return { store, mod: { CredentialManager, refreshKakaoOAuthToken } };
};
const account = { account_id: "a1", oauth_token: "old-access-secret", refresh_token: "old-refresh-secret", device_uuid: "dev1", user_id: 9 };

test("a refresh saves the renewed tokens as the current account; a refused or impossible refresh says why without any token", async () => {
  const ok = sdk({ ...account }, async () => ({ accessToken: "new-access-secret", refreshToken: "new-refresh-secret" }));
  expect(await refreshLogin(ok.mod)).toEqual({ ok: true });
  expect([ok.store.account?.["oauth_token"], ok.store.account?.["refresh_token"], ok.store.account?.["device_uuid"], ok.store.current, ok.store.pendingCleared]).toEqual(["new-access-secret", "new-refresh-secret", "dev1", "a1", true]);
  expect(ok.store.refreshCalls).toEqual([{ accessToken: "old-access-secret", refreshToken: "old-refresh-secret", deviceUuid: "dev1" }]);

  const refused = sdk({ ...account }, async () => {
    throw Object.assign(new Error("KakaoTalk OAuth token refresh failed (refresh_rejected)"), { code: "refresh_rejected", serverStatus: -950, httpStatus: 401 });
  });
  const back = await refreshLogin(refused.mod);
  expect([back, refused.store.account?.["oauth_token"]]).toEqual([{ ok: false, why: "refresh_rejected server=-950 http=401" }, "old-access-secret"]);
  expect(JSON.stringify(back)).not.toContain("secret");

  const none = sdk({ ...account, refresh_token: "" }, async () => ({ accessToken: "x", refreshToken: "y" }));
  expect([await refreshLogin(none.mod), none.store.refreshCalls]).toEqual([{ ok: false, why: "no_refresh_token" }, []]);
  expect(await refreshLogin(sdk(null, async () => ({ accessToken: "x", refreshToken: "y" })).mod)).toEqual({ ok: false, why: "no_refresh_token" });
  const odd = await refreshLogin(sdk({ ...account }, async () => {
    throw new Error("sent old-refresh-secret");
  }).mod);
  expect([odd.ok, JSON.stringify(odd).includes("secret")]).toEqual([false, false]);
});
