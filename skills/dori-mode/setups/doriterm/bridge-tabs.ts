// The bridge rows as tabs of the Doriterm window. The window draws the layout document of the host's own hc core, and only
// a tab in it is seen. Every write goes through the doriterm-ultimate skill's SDK, which refuses a tab that shows a
// terminal the owner opened and journals each change (dt.workspace.undo()).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SPACE = "dori";

// the part of the SDK's dt.workspace used here (references/window.md of that skill)
export type Workspace = {
  spaces(): Promise<readonly { readonly tabs: readonly { readonly terminals: readonly { readonly address: string; readonly known: boolean; readonly protected: boolean }[] }[] }[]>;
  ensureSpace(name: string): Promise<unknown>;
  show(terminal: string, space: string, given: { readonly name: string; readonly at?: number }): Promise<unknown>;
  hidePane(pane: string): Promise<unknown>;
};

export type Tabs = {
  // a terminal already in a tab, in any space, stays where the owner put it
  show(address: string, name: string, at?: number): Promise<void>;
  hide(address: string): Promise<void>;
};

export function tabsOf(workspace: Workspace): Tabs {
  const tabOf = async (address: string) => (await workspace.spaces()).flatMap((s) => s.tabs).find((t) => t.terminals.some((x) => x.address === address));
  return {
    async show(address, name, at) {
      if (await tabOf(address)) return;
      await workspace.ensureSpace(SPACE);
      await workspace.show(address, SPACE, at === undefined ? { name } : { name, at });
    },
    async hide(address) {
      const tab = await tabOf(address);
      // a tab the owner put a terminal of their own in is theirs now
      if (!tab || tab.terminals.some((t) => t.known && t.protected)) return;
      await workspace.hidePane(address);
    },
  };
}

type Sdk = { connect(options: { hc: { session: string } }): { readonly workspace: Workspace; close(): Promise<void> } };
const SDK = ".agents/skills/doriterm-ultimate/scripts/sdk.ts";

// undefined without the skill: the rows still run, as before there were tabs. A skill that does not load is not that: its tabs
// fail, so an ended row keeps its record until the tab can go. `session` is the core the rows live in; naming it keeps the
// SDK off an inherited HC_SOCKET.
export async function openTabs(session: string, home = homedir()): Promise<(Tabs & { close(): Promise<void> }) | undefined> {
  const path = join(home, SDK);
  if (!existsSync(path)) return undefined;
  try {
    const dt = ((await import(path)) as Sdk).connect({ hc: { session } });
    return { ...tabsOf(dt.workspace), close: () => dt.close() };
  } catch (e) {
    const broken = () => Promise.reject(e);
    return { show: broken, hide: broken, close: async () => {} };
  }
}
