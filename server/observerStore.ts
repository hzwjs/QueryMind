import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StoredRun } from "./conversationStore.ts";
import type { LearningSelection } from "./learningStore.ts";
import type { KnowledgeScope, KnowledgeSource } from "./knowledgeTypes.ts";

export type ObserverStatus = "waiting" | "running" | "completed" | "failed" | "interrupted";
export type ObserverTask = {
  id: string;
  owner: string;
  sourceRunId: string;
  scope: KnowledgeScope;
  selections: LearningSelection[];
  status: ObserverStatus;
  run?: StoredRun;
  createdAt: number;
  updatedAt: number;
};

type Row = {
  id: string;
  scope: string;
  owner: string;
  sourceRunId: string;
  mode: KnowledgeScope;
  selections: string;
  status: ObserverStatus;
  runId: string | null;
  createdAt: number;
  updatedAt: number;
};

type Hooks = {
  atomic<T>(operation: () => T): T;
  currentAccess(): boolean;
  findRun(owner: string, id: string): StoredRun | undefined;
  visible(run: StoredRun): boolean;
  allowedOrigin(run: StoredRun, origin: { kind: KnowledgeSource["kind"]; label: string; run?: string; ref?: string }): boolean;
  claim(task: ObserverTask): StoredRun;
  interrupt(run: StoredRun): void;
};

const active = "('waiting','running')";

export class ObserverStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly scope: string,
    private readonly now: () => number,
    private readonly hooks: Hooks,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS observer_jobs(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL,
        sourceRunId TEXT NOT NULL REFERENCES runs(id), mode TEXT NOT NULL CHECK(mode IN ('personal','enterprise')),
        selections TEXT NOT NULL, status TEXT NOT NULL,
        runId TEXT UNIQUE REFERENCES runs(id), createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE(scope,sourceRunId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS observer_jobs_pending ON observer_jobs(scope,status,createdAt);
    `);
    const stale = db.prepare("SELECT id,owner,runId FROM observer_jobs WHERE scope=? AND status='running'")
      .all(this.scope) as Array<{ id: string; owner: string; runId: string | null }>;
    if (stale.length) this.hooks.atomic(() => {
      const updatedAt = this.now();
      for (const row of stale) {
        const run = row.runId && this.hooks.findRun(row.owner, row.runId);
        if (run && ["pending", "running", "stopping"].includes(run.state)) this.hooks.interrupt(run);
        db.prepare("UPDATE observer_jobs SET status='waiting',runId=NULL,updatedAt=? WHERE scope=? AND id=? AND status='running'")
          .run(updatedAt, this.scope, row.id);
      }
    });
  }

  private row(id: string) {
    return this.db.prepare("SELECT * FROM observer_jobs WHERE scope=? AND id=?").get(this.scope, id) as Row | undefined;
  }

  private task(row: Row): ObserverTask {
    return {
      id: row.id, owner: row.owner, sourceRunId: row.sourceRunId, scope: row.mode,
      selections: JSON.parse(row.selections), status: row.status,
      run: row.runId ? this.hooks.findRun(row.owner, row.runId) : undefined,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  get(id: string) {
    const row = this.row(id);
    return row && this.task(row);
  }

  forRun(run: StoredRun) {
    const row = this.db.prepare("SELECT * FROM observer_jobs WHERE scope=? AND runId=?")
      .get(this.scope, run.id) as Row | undefined;
    return row && this.task(row);
  }

  pending() {
    return (this.db.prepare(`SELECT * FROM observer_jobs WHERE scope=? AND status IN ${active} ORDER BY createdAt,rowid`)
      .all(this.scope) as Row[]).map((row) => this.task(row));
  }

  invalidatePreviousScopes() {
    this.db.prepare(`UPDATE observer_jobs SET status='failed',updatedAt=? WHERE scope<>? AND status IN ${active}`)
      .run(this.now(), this.scope);
  }

  enqueue(source: StoredRun, selections: LearningSelection[]) {
    if (!this.hooks.currentAccess() || source.background || source.state !== "published" || !this.hooks.visible(source)) return;
    return this.hooks.atomic(() => {
      const existing = this.db.prepare("SELECT * FROM observer_jobs WHERE scope=? AND sourceRunId=?")
        .get(this.scope, source.id) as Row | undefined;
      if (existing) return this.task(existing);
      const id = randomUUID();
      const at = this.now();
      this.db.prepare(`INSERT INTO observer_jobs(id,scope,owner,sourceRunId,mode,selections,status,createdAt,updatedAt)
        VALUES(?,?,?,?,?,?,'waiting',?,?)`).run(
        id, this.scope, source.owner, source.id, source.mode === "enterprise" ? "enterprise" : "personal",
        JSON.stringify(selections), at, at,
      );
      return this.task(this.row(id)!);
    });
  }

  authorized(id: string) {
    const task = this.get(id);
    if (!task || !this.hooks.currentAccess()) return false;
    const source = this.hooks.findRun(task.owner, task.sourceRunId);
    if (!source || source.background || source.state !== "published" || !this.hooks.visible(source)) return false;
    const access = task.run ?? source;
    return (access.mode ?? "personal") === task.scope && task.selections.every(({ origin }) => this.hooks.allowedOrigin(access, origin));
  }

  start(id: string) {
    return this.hooks.atomic(() => {
      const row = this.row(id);
      if (!row || row.status !== "waiting") return;
      const task = this.task(row);
      if (!this.authorized(id)) return;
      const run = this.hooks.claim(task);
      const updated = this.db.prepare("UPDATE observer_jobs SET runId=?,status='running',updatedAt=? WHERE id=? AND status='waiting'")
        .run(run.id, this.now(), id);
      if (!updated.changes) return;
      return this.task(this.row(id)!);
    });
  }

  finish(run: StoredRun, status: Exclude<ObserverStatus, "waiting" | "running">) {
    return this.hooks.atomic(() => {
      const updated = this.db.prepare("UPDATE observer_jobs SET status=?,updatedAt=? WHERE scope=? AND runId=? AND status IN ('running','interrupted')")
        .run(status, this.now(), this.scope, run.id);
      return Boolean(updated.changes);
    });
  }

  cancelForRuns(ids: readonly string[]) {
    if (!ids.length) return;
    const placeholders = ids.map(() => "?").join(",");
    this.db.prepare(`UPDATE observer_jobs SET status='failed',updatedAt=? WHERE scope=? AND sourceRunId IN (${placeholders}) AND status IN ${active}`)
      .run(this.now(), this.scope, ...ids);
  }
}
