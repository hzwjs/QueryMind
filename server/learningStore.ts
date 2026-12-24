import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StoredRun } from "./conversationStore.ts";
import { KnowledgeError, type Origin, type OriginField } from "./knowledgeStore.ts";
import type { LearningPlanInput, LearningPlanReceipt, LearningWake } from "./learningContract.ts";
import type { LearningAction, LearningDetail, LearningItem, LearningStatus, LearningWhen } from "./learningTypes.ts";
import type { KnowledgeCitation, KnowledgeScope, KnowledgeSource } from "./knowledgeTypes.ts";

type Trigger = { kind: LearningWhen; at?: number; noteId?: string };
export type LearningSelection = { ref: string; origin: Origin };
type PlanRow = {
  id: string; owner: string; originRunId: string; anchorRunId: string; callId: string; mode: KnowledgeScope;
  input: string; selections: string; trigger: LearningWhen; dueAt: number | null; noteId: string | null;
  status: LearningStatus | "draft"; wake: string | null; runId: string | null; afterEvent: number;
  needsOpportunity: number; manualOpportunity: number; createdAt: number; updatedAt: number;
};

export type LearningTask = {
  id: string;
  owner: string;
  originRunId: string;
  anchorRunId: string;
  scope: KnowledgeScope;
  callId: string;
  input: LearningPlanInput;
  selections: LearningSelection[];
  trigger: Trigger;
  status: LearningStatus;
  wake?: LearningWake;
  run?: StoredRun;
  createdAt: number;
  updatedAt: number;
};

export type LearningFinish = "canceled" | "interrupted" | "failed" | "stop_unconfirmed";
type Hooks = {
  atomic<T>(operation: () => T): T;
  currentAccess(): boolean;
  findRun(owner: string, id: string): StoredRun | undefined;
  visible(run: StoredRun): boolean;
  allowedOrigin(run: StoredRun, origin: Origin): boolean;
  claim(task: LearningTask, inherited: StoredRun[]): StoredRun;
  stop(run: StoredRun): void;
  evidence(run: StoredRun): { origins: Origin[]; delivered: ReadonlySet<string> };
  source(run: StoredRun, origin: Origin): Promise<string | undefined>;
  citations(run: StoredRun): KnowledgeCitation[];
  answer(run: StoredRun): Promise<string | undefined>;
};

const pending = "('waiting','running','pausing','paused','canceling')";
const whenValues: LearningWhen[] = ["idle", "at", "knowledge_changed", "connected", "skip"];

function triggerOf(input: LearningPlanInput, now: number): Trigger {
  if (!whenValues.includes(input.when) || typeof input.topic !== "string" || !input.topic.trim() ||
    input.reason !== undefined && typeof input.reason !== "string" ||
    input.sources !== undefined && (!Array.isArray(input.sources) || input.sources.some((ref) => typeof ref !== "string" || !ref.trim()))) {
    throw new KnowledgeError("knowledge_invalid", "学习安排需要 topic 和有效的 when。");
  }
  if (input.when === "at") {
    const parts = typeof input.at === "string"
      ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(input.at) : undefined;
    const [year, month, day, hour] = parts?.slice(1).map(Number) ?? [];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const at = parts && day >= 1 && day <= monthDays[month - 1] && hour < 24 ? Date.parse(parts[0]) : Number.NaN;
    if (!Number.isSafeInteger(at) || at <= now || input.noteId !== undefined) {
      throw new KnowledgeError("knowledge_invalid", "到期安排需要包含时区的未来时间 at。");
    }
    return { kind: input.when, at };
  }
  if (input.when === "knowledge_changed") {
    if (typeof input.noteId !== "string" || !input.noteId.trim() || input.at !== undefined) {
      throw new KnowledgeError("knowledge_invalid", "知识变更安排需要当前可读的 noteId。");
    }
    return { kind: input.when, noteId: input.noteId };
  }
  if (input.at !== undefined || input.noteId !== undefined) throw new KnowledgeError("knowledge_invalid", "at 和 noteId 需匹配指定的触发条件。");
  return { kind: input.when };
}

export class LearningStore {
  constructor(private db: DatabaseSync, private scope: string, private now: () => number, private hooks: Hooks) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS learning_plans(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, originRunId TEXT NOT NULL REFERENCES runs(id),
        anchorRunId TEXT NOT NULL REFERENCES runs(id), callId TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('personal','enterprise')),
        input TEXT NOT NULL, selections TEXT NOT NULL, trigger TEXT NOT NULL, dueAt INTEGER, noteId TEXT,
        status TEXT NOT NULL, wake TEXT, runId TEXT UNIQUE REFERENCES runs(id),
        afterEvent INTEGER NOT NULL DEFAULT 0, needsOpportunity INTEGER NOT NULL DEFAULT 0,
        manualOpportunity INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        UNIQUE(originRunId,callId)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS learning_plans_owner ON learning_plans(scope,owner,createdAt);
      CREATE INDEX IF NOT EXISTS learning_plans_pending ON learning_plans(scope,status,dueAt);
      CREATE TABLE IF NOT EXISTS learning_events(
        id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, kind TEXT NOT NULL,
        at INTEGER NOT NULL, owner TEXT, noteId TEXT, version INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS learning_events_kind ON learning_events(scope,kind,id);
      CREATE UNIQUE INDEX IF NOT EXISTS learning_events_note ON learning_events(scope,noteId,version);
      CREATE TABLE IF NOT EXISTS learning_foreground(scope TEXT PRIMARY KEY) STRICT;
    `);
  }

  /** The caller owns the exclusive startup transaction for the directory. */
  invalidatePreviousScopes() {
    // The exclusive catalog lock makes an older authorization's work inert.
    // A later return to that scope must not resume its previous plans.
    this.db.prepare(`UPDATE learning_plans SET status=CASE
      WHEN EXISTS (SELECT 1 FROM executions e WHERE e.runId=learning_plans.runId AND e.settled=0) THEN 'stop_unconfirmed'
      WHEN status='canceling' AND wake IS NOT NULL THEN 'stop_unconfirmed'
      WHEN wake IS NULL THEN 'canceled' ELSE 'interrupted' END,updatedAt=?
      WHERE scope<>? AND status IN ${pending}`).run(this.now(), this.scope);
    this.db.prepare("DELETE FROM learning_plans WHERE scope<>? AND status='draft'").run(this.scope);
    this.db.prepare("DELETE FROM learning_foreground WHERE scope<>?").run(this.scope);
  }

  markForeground() {
    this.db.prepare("INSERT OR IGNORE INTO learning_foreground(scope) VALUES(?)").run(this.scope);
  }

  settleForeground() {
    if (!this.hooks.currentAccess()) return false;
    return this.hooks.atomic(() => {
      const removed = this.db.prepare(`DELETE FROM learning_foreground WHERE scope=? AND NOT EXISTS (
        SELECT 1 FROM runs WHERE scope=? AND background=0 AND state IN ('pending','running','stopping')
      )`).run(this.scope, this.scope);
      if (!removed.changes) return false;
      this.event("idle");
      return true;
    });
  }

  private row(id: string) {
    return this.db.prepare("SELECT * FROM learning_plans WHERE scope=? AND id=? AND status<>'draft'")
      .get(this.scope, id) as PlanRow | undefined;
  }

  private task(row: PlanRow): LearningTask {
    if (row.status === "draft") throw new Error("学习安排尚未发布。");
    return {
      id: row.id, owner: row.owner, scope: row.mode, originRunId: row.originRunId, anchorRunId: row.anchorRunId, callId: row.callId,
      input: JSON.parse(row.input), selections: JSON.parse(row.selections),
      trigger: { kind: row.trigger, at: row.dueAt ?? undefined, noteId: row.noteId ?? undefined },
      status: row.status, wake: row.wake ? JSON.parse(row.wake) : undefined,
      run: row.runId ? this.hooks.findRun(row.owner, row.runId) : undefined,
      createdAt: row.createdAt, updatedAt: row.updatedAt,
    };
  }

  get(id: string) {
    const row = this.row(id);
    return row && this.task(row);
  }

  /** Internal locators for Pi inspection. Browser routes use list/detail/source. */
  getRun(owner: string, id: string) {
    return this.hooks.findRun(owner, id);
  }

  forRun(run: StoredRun) {
    const row = this.db.prepare("SELECT * FROM learning_plans WHERE scope=? AND owner=? AND runId=? AND status<>'draft'")
      .get(this.scope, run.owner, run.id) as PlanRow | undefined;
    return row && this.task(row);
  }

  pending(): LearningTask[] {
    return (this.db.prepare(`SELECT * FROM learning_plans WHERE scope=? AND status IN ${pending} ORDER BY createdAt,rowid`)
      .all(this.scope) as PlanRow[]).map((row) => this.task(row));
  }

  private parents(task: LearningTask) {
    if (!this.hooks.currentAccess()) return;
    const ids = [...new Set([task.originRunId, task.anchorRunId])];
    const rows: StoredRun[] = [];
    for (const id of ids) {
      const run = this.hooks.findRun(task.owner, id);
      if (!run || run.state !== "published" || !this.hooks.visible(run) ||
        (run.mode ?? "personal") !== task.scope || (id === task.anchorRunId && run.background)) return;
      rows.push(run);
    }
    return rows;
  }

  private permitted(task: LearningTask) {
    const from = this.parents(task);
    if (!from || task.run && !this.hooks.visible(task.run)) return false;
    const access = task.run ?? from[0];
    return task.selections.every(({ origin }) => this.hooks.allowedOrigin(access, origin));
  }

  authorized(id: string) {
    const task = this.get(id);
    return !!task && this.permitted(task);
  }

  canRun(id: string) {
    const task = this.get(id);
    return task?.status === "running" && this.permitted(task);
  }

  async stage(run: StoredRun, input: LearningPlanInput, callId: string, allowed: () => void,
    resolve: (ref: string, field: OriginField) => Promise<LearningSelection | undefined>): Promise<LearningPlanReceipt> {
    try {
      allowed();
      const old = this.db.prepare("SELECT id,input FROM learning_plans WHERE originRunId=? AND callId=?").get(run.id, callId);
      if (old) {
        if (old.input !== JSON.stringify(input)) throw new KnowledgeError("knowledge_invalid", "原调用的学习安排与重试参数不符。");
        return { ok: true, id: String(old.id) };
      }
      const trigger = triggerOf(input, this.now());
      const parent = run.background ? this.forRun(run) : undefined;
      if (run.background && !parent) throw new KnowledgeError("knowledge_unavailable", "当前没有获准的学习安排。");
      const selections: LearningSelection[] = [];
      const fields = (input.sources ?? []).map<[string, OriginField]>((ref, position) => [ref, `sources[${position}]`]);
      if (trigger.noteId) fields.push([trigger.noteId, "noteId"]);
      const checkedRefs = new Set<string>();
      for (const [ref, field] of fields) {
        if (checkedRefs.has(ref)) continue;
        checkedRefs.add(ref);
        const source = await resolve(ref, field);
        if (!source || ref === trigger.noteId && source.origin.note?.id !== ref || !this.hooks.allowedOrigin(run, source.origin)) {
          throw new KnowledgeError("knowledge_unavailable", "学习依据不存在，或当前没有访问权限。");
        }
        selections.push(source);
      }
      allowed();
      const id = randomUUID();
      const at = this.now();
      this.db.prepare(`INSERT INTO learning_plans(id,scope,owner,originRunId,anchorRunId,callId,mode,input,
        selections,trigger,dueAt,noteId,status,needsOpportunity,createdAt,updatedAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
        .run(id, this.scope, run.owner, run.id, parent?.anchorRunId ?? run.id, callId, run.mode ?? "personal",
          JSON.stringify(input), JSON.stringify(selections), trigger.kind, trigger.at ?? null, trigger.noteId ?? null,
          Number(trigger.kind === "at" && parent?.wake?.kind === "at"), at, at);
      return { ok: true, id };
    } catch (error) {
      if (!(error instanceof KnowledgeError)) throw error;
      return { ok: false, code: error.code, message: error.message };
    }
  }

  /** The caller owns the same catalog transaction that publishes knowledge and the Pi answer. */
  publish(run: StoredRun) {
    const drafts = this.db.prepare("SELECT * FROM learning_plans WHERE scope=? AND originRunId=? AND status='draft'")
      .all(this.scope, run.id) as PlanRow[];
    const watermark = Number(this.db.prepare("SELECT COALESCE(MAX(id),0) AS mark FROM learning_events WHERE scope=?").get(this.scope)?.mark);
    for (const draft of drafts) {
      const status = draft.trigger === "skip" ? "skipped" : "waiting";
      if (!this.permitted(this.task({ ...draft, status }))) throw new KnowledgeError("knowledge_unavailable", "学习依据的访问权限发生变化。");
      this.db.prepare("UPDATE learning_plans SET status=?,afterEvent=?,updatedAt=? WHERE id=? AND status='draft'")
        .run(status, watermark, this.now(), draft.id);
    }
    return drafts;
  }

  discard(run: StoredRun) {
    this.db.prepare("DELETE FROM learning_plans WHERE scope=? AND originRunId=? AND status='draft'").run(this.scope, run.id);
  }

  event(kind: "idle" | "connected", owner?: string) {
    if (!this.hooks.currentAccess()) return;
    const interested = this.db.prepare(`SELECT 1 FROM learning_plans p WHERE p.scope=? AND
      p.status IN ('waiting','paused') AND p.wake IS NULL AND (? IS NULL OR p.owner=?) AND
      (p.trigger=? OR (?='idle' AND p.trigger='at' AND p.needsOpportunity=1 AND p.manualOpportunity=0)) AND
      NOT EXISTS (SELECT 1 FROM learning_events e WHERE e.scope=p.scope AND e.id>p.afterEvent
        AND e.kind=? AND (e.owner IS NULL OR e.owner=p.owner)) LIMIT 1`)
      .get(this.scope, owner ?? null, owner ?? null, kind, kind, kind);
    if (!interested) return;
    this.db.prepare("INSERT INTO learning_events(scope,kind,at,owner) VALUES(?,?,?,?)")
      .run(this.scope, kind, this.now(), owner ?? null);
  }

  knowledgeEvent(owner: string, id: string, version: number, scope: KnowledgeScope) {
    const interested = this.db.prepare(`SELECT 1 FROM learning_plans p WHERE p.scope=? AND
      p.status IN ('waiting','paused') AND p.wake IS NULL AND p.noteId=? AND (?='enterprise' OR p.owner=?) AND
      NOT EXISTS (SELECT 1 FROM learning_events e WHERE e.scope=p.scope AND e.id>p.afterEvent
        AND e.kind='knowledge_changed' AND e.noteId=p.noteId AND (e.owner IS NULL OR e.owner=p.owner)) LIMIT 1`)
      .get(this.scope, id, scope, owner);
    if (!interested) return;
    this.db.prepare("INSERT OR IGNORE INTO learning_events(scope,kind,at,owner,noteId,version) VALUES(?,'knowledge_changed',?,?,?,?)")
      .run(this.scope, this.now(), scope === "enterprise" ? null : owner, id, version);
  }

  private opportunity(row: PlanRow) {
    if (!row.needsOpportunity || row.manualOpportunity) return true;
    return !!this.db.prepare(`SELECT 1 FROM learning_events WHERE scope=? AND id>? AND kind='idle' AND (owner IS NULL OR owner=?) LIMIT 1`)
      .get(this.scope, row.afterEvent, row.owner);
  }

  private eligible(row: PlanRow): LearningWake | undefined {
    if (row.status !== "waiting" || !this.opportunity(row)) return;
    if (row.trigger === "at") {
      if (row.dueAt !== null && row.dueAt <= this.now()) return { kind: "at", at: row.dueAt };
      return;
    }
    if (row.trigger === "skip") return;
    const event = this.db.prepare(`SELECT id,at,noteId,version FROM learning_events WHERE scope=? AND kind=? AND id>?
      AND (owner IS NULL OR owner=?) AND noteId IS ? ORDER BY id LIMIT 1`)
      .get(this.scope, row.trigger, row.afterEvent, row.owner, row.noteId);
    if (event) return {
      kind: row.trigger, at: Number(event.at), eventId: Number(event.id),
      ...(event.noteId === null ? {} : { noteId: String(event.noteId), version: Number(event.version) }),
    };
  }

  private pruneEvents() {
    this.db.prepare(`DELETE FROM learning_events WHERE scope=? AND id<=COALESCE((
      SELECT MIN(afterEvent) FROM learning_plans WHERE scope=? AND status IN ('waiting','paused') AND wake IS NULL
    ),id)`).run(this.scope, this.scope);
  }

  /** A restored permission may restore access to records, but never a revoked job. */
  invalidate(id?: string) {
    const requested = id && this.get(id);
    const candidates = id ? requested ? [requested] : [] : this.pending();
    for (const task of candidates) {
      if (!["waiting", "running", "pausing", "paused"].includes(task.status) || this.permitted(task)) continue;
      if (task.run) this.hooks.stop(task.run);
      this.db.prepare("UPDATE learning_plans SET status=?,updatedAt=? WHERE id=?")
        .run(task.run ? "canceling" : "canceled", this.now(), task.id);
    }
    this.pruneEvents();
  }

  next(id: string) {
    const row = this.row(id);
    return row && this.permitted(this.task(row)) ? this.eligible(row) : undefined;
  }

  nextAt() {
    const rows = this.db.prepare(`SELECT * FROM learning_plans WHERE scope=? AND trigger='at' AND status='waiting'
      AND dueAt>? ORDER BY dueAt`).all(this.scope, this.now()) as PlanRow[];
    return rows.find((row) => this.opportunity(row) && this.permitted(this.task(row)))?.dueAt ?? undefined;
  }

  reserve(id: string) {
    return this.hooks.atomic(() => {
      const task = this.get(id);
      if (!task || !["waiting", "paused"].includes(task.status) || !this.permitted(task)) return;
      if (task.run) return task.run;
      const inherited = this.parents(task);
      if (!inherited) return;
      const run = this.hooks.claim(task, inherited);
      this.db.prepare("UPDATE learning_plans SET runId=? WHERE id=? AND runId IS NULL").run(run.id, id);
      return run;
    });
  }

  start(id: string, wake: LearningWake) {
    return this.hooks.atomic(() => {
      const task = this.get(id);
      const expected = task && this.next(id);
      if (!task?.run || !expected || expected.kind !== wake.kind || expected.at !== wake.at ||
        expected.eventId !== wake.eventId || expected.noteId !== wake.noteId || expected.version !== wake.version) return;
      const { changes } = this.db.prepare("UPDATE learning_plans SET wake=?,status='running',updatedAt=? WHERE id=? AND status='waiting'")
        .run(JSON.stringify(expected), this.now(), id);
      if (changes) this.pruneEvents();
      return changes ? task.run : undefined;
    });
  }

  control(owner: string, id: string, action: LearningAction) {
    return this.hooks.atomic(() => {
      const row = this.row(id);
      if (!row || row.owner !== owner || !this.permitted(this.task(row))) return;
      const task = this.task(row);
      let next: LearningStatus | undefined;
      let opportunity = row.manualOpportunity;
      if (action === "pause") {
        if (task.status === "running") next = "pausing";
        if (task.status === "waiting") next = "paused";
        if (task.status === "pausing" || task.status === "paused") return task;
      }
      if (action === "resume" && (task.status === "pausing" || task.status === "paused" ||
        (task.status === "waiting" && !this.opportunity(row)))) {
        next = task.wake ? "running" : "waiting";
        opportunity = 1;
      }
      if (action === "cancel") {
        if (task.status === "canceling" || task.status === "canceled") return task;
        if (["waiting", "running", "pausing", "paused"].includes(task.status)) {
          next = task.run ? "canceling" : "canceled";
          if (task.run) this.hooks.stop(task.run);
        }
      }
      if (!next) return;
      this.db.prepare("UPDATE learning_plans SET status=?,manualOpportunity=?,updatedAt=? WHERE id=?")
        .run(next, opportunity, this.now(), id);
      this.pruneEvents();
      return this.get(id);
    });
  }

  confirmPause(id: string) {
    return !!this.db.prepare("UPDATE learning_plans SET status='paused',updatedAt=? WHERE scope=? AND id=? AND status='pausing'")
      .run(this.now(), this.scope, id).changes;
  }

  /** Commits under the publication lock. A stop or pause wins before publication. */
  complete(run: StoredRun, followUps: readonly PlanRow[], changedKnowledge: boolean) {
    const changed = this.db.prepare(`UPDATE learning_plans SET status=?,updatedAt=? WHERE scope=? AND runId=? AND status='running'`)
      .run(followUps.some(({ trigger }) => trigger !== "skip") ? "rescheduled"
        : !changedKnowledge && followUps.some(({ trigger }) => trigger === "skip") ? "skipped" : "completed",
      this.now(), this.scope, run.id);
    if (!changed.changes) throw new Error("学习安排已停止或暂停。");
  }

  finish(run: StoredRun, status: LearningFinish) {
    const saved = this.db.prepare(`UPDATE learning_plans SET status=?,updatedAt=? WHERE scope=? AND runId=? AND status IN ${pending}`)
      .run(status, this.now(), this.scope, run.id);
    if (saved.changes) this.pruneEvents();
    return !!saved.changes;
  }

  item(task: LearningTask): LearningItem {
    const row = this.row(task.id);
    const { id, scope, status, createdAt, updatedAt, trigger, input, wake } = task;
    return {
      id, topic: input.topic, scope, status, createdAt, updatedAt, when: trigger.kind,
      at: trigger.at, reason: input.reason,
      ...(status === "waiting" && row?.status === "waiting" && !this.opportunity(row) ? { requiresOpportunity: true } : {}),
      ...(wake ? { wake: { kind: wake.kind, at: wake.at } } : {}),
    };
  }

  private fromOrigin(run: StoredRun) {
    const rows = this.db.prepare("SELECT * FROM learning_plans WHERE scope=? AND owner=? AND originRunId=? AND status<>'draft' ORDER BY rowid")
      .all(this.scope, run.owner, run.id) as PlanRow[];
    return rows.map((row) => this.task(row)).filter((task) => this.permitted(task));
  }

  citations(run: StoredRun) {
    return this.fromOrigin(run).map(({ id, input }) => ({ id, topic: input.topic }));
  }

  list(owner: string): LearningItem[] {
    if (!this.hooks.currentAccess()) return [];
    const rows = this.db.prepare("SELECT * FROM learning_plans WHERE scope=? AND owner=? AND status<>'draft' ORDER BY createdAt DESC,rowid DESC")
      .all(this.scope, owner) as PlanRow[];
    return rows.map((row) => this.task(row)).filter((task) => this.permitted(task)).map((task) => this.item(task));
  }

  private owned(owner: string, id: string) {
    const task = this.get(id);
    return task?.owner === owner && this.permitted(task) ? task : undefined;
  }

  private material(task: LearningTask) {
    const access = task.run ?? this.hooks.findRun(task.owner, task.originRunId)!;
    const family = task.run?.state === "published" ? this.hooks.evidence(task.run) : undefined;
    const sources = new Map<string, { origin: Origin; consulted: boolean }>();
    const material = [
      ...task.selections.map(({ origin, ref }) => ({ origin, consulted: family?.delivered.has(ref) ?? false })),
      ...(family?.origins ?? []).map((origin) => ({ origin, consulted: true })),
    ];
    for (const { origin, consulted } of material) {
      if (!this.hooks.allowedOrigin(access, origin)) continue;
      const key = JSON.stringify(origin.note ?? [origin.kind, origin.run, origin.ref]);
      const previous = sources.get(key);
      if (!previous || consulted && !previous.consulted) sources.set(key, { origin, consulted });
    }
    return { access, origins: [...sources.values()] };
  }

  async detail(owner: string, id: string): Promise<LearningDetail | undefined> {
    const task = this.owned(owner, id);
    if (!task) return;
    const run = task.run?.state === "published" ? task.run : undefined;
    const answer = run && await this.hooks.answer(run);
    if (!this.owned(owner, id)) return;
    const { origins } = this.material(task);
    const evidence = origins.map(({ origin: { kind, label, note }, consulted }, index) => ({ kind, label, note, index: index + 1, consulted }));
    return {
      ...this.item(task), answer, evidence, knowledge: run ? this.hooks.citations(run) : [],
      followUps: run ? this.fromOrigin(run).map((item) => this.item(item)) : [],
    };
  }

  async source(owner: string, id: string, index: number) {
    if (!Number.isSafeInteger(index) || index < 1) return;
    const task = this.owned(owner, id);
    if (!task) return;
    const { access, origins } = this.material(task);
    const origin = origins[index - 1]?.origin;
    if (!origin) return;
    const text = await this.hooks.source(access, origin);
    if (this.owned(owner, id) && this.hooks.allowedOrigin(access, origin)) return text;
  }
}
