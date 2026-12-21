// Upstream src/memory-store.ts from https://github.com/sisyphuslabs/dori-superagent/pull/354 (commit 6fe0eca), unchanged.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { affected, digest, inspect, parseChanges, project, type Page } from "./memory-evidence.ts";
import { Worklog, WorklogError } from "./worklog.ts";

type Attempt = { id: string; state: string; receipt: string | null; reason: string | null; created: number };
const lifetime = 86400000;
export class Memory {
  private readonly scope: string;
  private readonly db: Database;
  private readonly worklog: Worklog;
  constructor(root: string, platform: string, to: string, thread: string) {
    this.scope = JSON.stringify([platform, to, thread]);
    this.worklog = new Worklog(root);
    const folder = join(root, "memory");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.db = new Database(join(folder, "notes.sqlite"), { create: true, strict: true });
    this.db.run("PRAGMA busy_timeout=3000");
    this.db.run(`CREATE TABLE IF NOT EXISTS notes (
 scope TEXT NOT NULL, title TEXT NOT NULL, rev INTEGER NOT NULL, page TEXT NOT NULL, writer TEXT NOT NULL,
 PRIMARY KEY(scope,title,rev)) WITHOUT ROWID`);
    this.db.run(`CREATE TABLE IF NOT EXISTS attempts (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL, body TEXT, binding TEXT NOT NULL, created INTEGER NOT NULL,
 state TEXT NOT NULL, receipt TEXT, reason TEXT)`);
    this.db.run("CREATE INDEX IF NOT EXISTS by_scope ON attempts(scope,created)");
  }

  close() {
    this.db.close();
  }

  private heads() {
    const rows = this.db
      .query<{ page: string }, [string]>(
        `SELECT page FROM notes n WHERE scope=?1 AND
 rev=(SELECT MAX(rev) FROM notes WHERE scope=?1 AND title=n.title)`,
      )
      .all(this.scope);
    const pages = new Map<string, Page>();
    for (const row of rows) {
      const page = JSON.parse(row.page) as Page;
      pages.set(page.key, page);
    }
    return pages;
  }

  read(key: string, revision = 0) {
    return this.db
      .transaction(() => {
        const pages = this.heads();
        if (!key)
          return [...pages.values()].map((p) => ({ key: p.key, revision: p.revision, erased: p.note === null }));
        const head = pages.get(key)?.revision ?? 0;
        const row = this.db
          .query<{ page: string }, [string, string, number]>(
            "SELECT page FROM notes WHERE scope=? AND title=? AND rev=?",
          )
          .get(this.scope, key, revision || head);
        if (!row) return { status: "missing", head };
        const page = JSON.parse(row.page) as Page;
        pages.set(key, page);
        const downstream = affected(pages, key);
        return page.note === null
          ? { status: "erased", head, downstream }
          : { status: "ok", page, head, downstream, evidence: inspect(pages, key, this.worklog.read()) };
      })
      .deferred();
  }

  history(key: string) {
    return this.db
      .query<{ revision: number; requestId: string }, [string, string]>(
        "SELECT rev AS revision,writer AS requestId FROM notes WHERE scope=? AND title=? ORDER BY rev DESC LIMIT 8",
      )
      .all(this.scope, key);
  }

  stage(raw: string, text: string) {
    const batch = parseChanges(raw);
    return this.db
      .transaction(() => {
        const pages = this.heads();
        const reason = project(pages, batch, this.worklog.read());
        if (reason) throw new WorklogError("draft rejected: " + reason);
        const now = Date.now();
        this.db.run("DELETE FROM attempts WHERE scope=? AND created<=?", [this.scope, now - lifetime]);
        const id = randomUUID();
        this.db.run("INSERT INTO attempts(id,scope,body,binding,created,state) VALUES(?,?,?,?,?,'staged')", [
          id,
          this.scope,
          raw,
          digest(text),
          now,
        ]);
        return {
          id,
          state: "staged",
          changes: batch.map(({ key, base }) => ({ key, revision: base + 1, downstream: affected(pages, key) })),
        };
      })
      .immediate();
  }

  status(id: string) {
    const row = this.db
      .query<Attempt, [string, string]>("SELECT id,state,receipt,reason,created FROM attempts WHERE scope=? AND id=?")
      .get(this.scope, id);
    if (!row) throw new WorklogError("unknown draft in this destination");
    return row;
  }

  discard(id: string) {
    const result = this.db.run("DELETE FROM attempts WHERE scope=? AND id=? AND state='staged'", [this.scope, id]);
    if (!result.changes) throw new WorklogError("draft unavailable or already claimed");
    return { state: "discarded", id };
  }

  private batch(id: string) {
    const row = this.db
      .query<{ body: string }, [string, string]>(
        "SELECT body FROM attempts WHERE scope=? AND id=? AND body IS NOT NULL",
      )
      .get(this.scope, id);
    if (!row) throw new WorklogError("draft unavailable");
    return parseChanges(row.body);
  }

  claim(id: string, text: string) {
    this.db
      .transaction(() => {
        const result = this.db.run(
          `UPDATE attempts SET state='sending' WHERE scope=? AND id=? AND state='staged' AND binding=? AND created>?`,
          [this.scope, id, digest(text), Date.now() - lifetime],
        );
        if (result.changes !== 1) throw new WorklogError("draft unavailable, already claimed or message mismatch");
        const reason = project(this.heads(), this.batch(id), this.worklog.read());
        if (reason) throw new WorklogError("stale draft: " + reason);
      })
      .immediate();
  }

  acknowledge(id: string, receipt: string) {
    if (!receipt || receipt === "undefined" || receipt === "null") throw new WorklogError("missing delivery receipt");
    const result = this.db.run(
      "UPDATE attempts SET state='sent',receipt=? WHERE scope=? AND id=? AND state='sending'",
      [receipt, this.scope, id],
    );
    if (!result.changes) throw new WorklogError("expected a claimed draft");
  }

  settle(id: string) {
    return this.db
      .transaction(() => {
        const attempt = this.status(id);
        if (attempt.state !== "sent") return attempt;
        const batch = this.batch(id);
        const pages = this.heads();
        const reason =
          Date.now() - attempt.created >= lifetime ? "expired" : project(pages, batch, this.worklog.read());
        if (!reason)
          for (const { key, note, base } of batch) {
            this.db.run("INSERT INTO notes VALUES(?,?,?,?,?)", [
              this.scope,
              key,
              base + 1,
              JSON.stringify(pages.get(key)),
              id,
            ]);
            this.db.run("DELETE FROM notes WHERE scope=? AND title=? AND rev<=?", [
              this.scope,
              key,
              note === null ? base : base + 1 - 8,
            ]);
          }
        this.db.run("UPDATE attempts SET state=?,reason=?,body=NULL WHERE scope=? AND id=?", [
          reason ? "conflict" : "committed",
          reason,
          this.scope,
          id,
        ]);
        return this.status(id);
      })
      .immediate();
  }
}
