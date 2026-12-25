import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonValue } from "@earendil-works/chord/json";
import { DbxMcpClient } from "./dbxMcpClient.ts";
import { KnowledgeError, KnowledgeStore, type Origin, type OriginField } from "./knowledgeStore.ts";
import type { KnowledgeChange, KnowledgeScope, KnowledgeSource } from "./knowledgeTypes.ts";
import { LearningStore, type LearningFinish, type LearningSelection, type LearningTask } from "./learningStore.ts";
import { ObserverStore, type ObserverTask } from "./observerStore.ts";
import { sourceInfo } from "./agentRead.ts";
import {
  ancestors, category, excerpt, HistoryIndex, literalMatches, memoryBounds, pointers, publication,
  references, searchDocument, sessionEntries, type Lane, type MemoryQuery, type SearchSnapshot, type TurnMatch,
} from "./memorySearch.ts";
import {
  inspectPiRun, interruptPiGeneration, readPiLearningAnswer, readPiTurns, type PiAdmission, type PiPosition, type PiTurn,
} from "./piStorage.ts";
import { isRecoveryRef, recoveryEvidence, type PublishedRecovery, type RecoveryHistoryPage } from "./runRecovery.ts";
import {
  historySpans, historyText, projectHistorySpans, type HistorySpan, type QueryReceipt, type ReadSource, type ReadSourceInfo, type TurnArchive,
} from "./turnArchive.ts";
import type { MvpEvent, MvpResult } from "./types.ts";
import { parsePiInput, samePiInput, serializePiInput, type PiUserInput } from "./userInput.ts";

type State = "pending" | "running" | "stopping" | "published" | "failed" | "stopped" |
  "stop_unconfirmed" | "interrupted" | "execution_unconfirmed";
export type StoredRun = {
  mode?: "enterprise" | null;
  background?: 0 | 1;
  pinned?: 0 | 1;
  deleted?: 0 | 1;
  entry?: "retained" | "removed" | null;
  id: string;
  owner: string;
  tree: string;
  ref: string;
  parentId: string | null;
  title: string;
  startedAt: number;
  waitMs: number;
  state: State;
  code: string | null;
  pendingQuestion: string | null;
  pendingContent?: string | null;
  conversationId: string | null;
  submissionId: string | null;
  answerId: string | null;
};
type Attachment = { result?: MvpResult; evidence: PublishedRecovery["evidence"]; hasView?: boolean };
type OriginArchive = { knowledge?: { mode: KnowledgeScope }; readSource(id: string): Promise<ReadSource | undefined> };

function original(row: StoredRun, kind: string, text: string, data?: JsonValue): ReadSource {
  return { id: row.id + "/" + kind, kind, text, toolCallId: row.id, completeness: "complete", data };
}

function messages(row: StoredRun, turn: PiTurn) {
  return [original(row, "user", turn.question), original(row, "assistant", turn.answer)];
}

function attachments(row: StoredRun, result?: MvpResult) {
  if (!result) return [];
  const data = { columns: result.columns, rows: result.rows };
  const metadata = { rowCount: result.rowCount, complete: result.complete };
  return [original(row, "result", JSON.stringify({ ...metadata, ...data }), { result: data, metadata }),
    ...(result.openui ? [original(row, "view", result.openui)] : [])];
}

const inProgress = "('pending','running','stopping')";
const visibleInHistory = `r.background=0 AND r.deleted=0
  AND NOT EXISTS (SELECT 1 FROM knowledge_uses u JOIN knowledge_denials d ON d.id=u.id
    WHERE u.runId=r.id AND d.scope=r.scope AND d.owner IN ('',r.owner))`;
const projection = `id,owner,tree,ref,parentId,title,startedAt,waitMs,state,code,mode,background,
  pinned,deleted,entry,pendingQuestion,pendingContent,conversationId,submissionId,answerId`;

export function positionOf(run: StoredRun): PiPosition | undefined {
  const { conversationId, submissionId, answerId } = run;
  if (run.state === "published" && conversationId && submissionId && answerId) {
    return { conversationId, submissionId, answerId };
  }
}

function currentScope(key: Buffer) {
  // Bind the directory to the data access configuration without persisting
  // command arguments. External changes to grants require a new scope version.
  const env = process.env;
  const repo = env.QUERYMIND_REPO_ROOT;
  return createHmac("sha256", key).update(JSON.stringify([
    "data-access", env.QUERYMIND_ACCESS_SCOPE, env.QUERYMIND_MODE === "fixture",
    env.DBX_MCP_COMMAND, env.DBX_MCP_ARGS, env.DBX_MCP_TOOL,
    env.DBX_CONNECTION_ID, env.DBX_CONNECTION_NAME, env.DBX_DATABASE, env.DBX_DATABASES,
    env.DBX_DATA_DIR, env.DBX_SECRET_KEY_FILE,
    repo ? existsSync(repo) ? realpathSync(repo) : { unavailable: resolve(repo) } : null,
  ])).digest("base64url");
}

function privateDatabase(path: string) {
  if (!existsSync(path)) closeSync(openSync(path, "wx", 0o600));
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077)) throw new Error("会话文件须由服务账户独占读写。");
  return new DatabaseSync(path);
}

function setupDirectory(dir: string, clientDist?: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077)) throw new Error("请使用服务账户独占的会话目录。");
  for (const root of [process.env.QUERYMIND_REPO_ROOT, clientDist]) {
    if (!root || !existsSync(root)) continue;
    const path = relative(realpathSync(root), realpathSync(dir));
    if (path !== ".." && !path.startsWith(".." + sep)) throw new Error("会话存储不能放在 Agent 可读的仓库或公开站点内。");
  }
}

// This catalog contains admission identities, publication pointers and
// attachments. Pi owns the submitted text and the conversation graph.
export class ConversationStore {
  private readonly dir: string;
  private readonly db: DatabaseSync;
  private readonly searchIndex: HistoryIndex;
  readonly knowledge: KnowledgeStore;
  readonly learning: LearningStore;
  readonly observer: ObserverStore;
  private readonly lock: DatabaseSync;
  private readonly scope: string;
  private readonly key: Buffer;
  readonly ready: Promise<void>;
  private readonly recovering = new Map<string, Promise<void>>();
  private closed = false;

  constructor(dir: string, private readonly now = Date.now, clientDist?: string) {
    this.dir = resolve(dir);
    setupDirectory(this.dir, clientDist);
    // An exclusive SQLite lock is released by the OS even after SIGKILL.
    // Keep it separate from the catalog so normal commits cannot release it.
    this.lock = privateDatabase(join(this.dir, "writer.sqlite"));
    try {
      this.lock.exec("BEGIN EXCLUSIVE");
      const keyFile = join(this.dir, "owner.key");
      if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { flag: "wx", mode: 0o600 });
      const keyStat = lstatSync(keyFile);
      if (!keyStat.isFile() || keyStat.size !== 32 || (keyStat.mode & 0o077)) throw new Error("无法使用会话签名材料。");
      this.key = readFileSync(keyFile);
      this.scope = currentScope(this.key);
      this.db = privateDatabase(join(this.dir, "directory.sqlite"));
      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -64000;
        PRAGMA foreign_keys = ON;
        CREATE TABLE IF NOT EXISTS runs(
          id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, tree TEXT NOT NULL,
          ref TEXT NOT NULL, parentId TEXT REFERENCES runs(id), title TEXT NOT NULL,
          startedAt INTEGER NOT NULL, waitMs INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL, code TEXT, pendingQuestion TEXT, pendingContent TEXT, conversationId TEXT, submissionId TEXT, answerId TEXT,
          blocked INTEGER NOT NULL DEFAULT 0, attachment TEXT, resultId TEXT, viewSourceId TEXT,
          UNIQUE(scope, owner, ref)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS runs_parent ON runs(parentId);
        CREATE INDEX IF NOT EXISTS runs_tree ON runs(tree, blocked);
        CREATE TABLE IF NOT EXISTS progress(
          runId TEXT REFERENCES runs(id), seq INTEGER NOT NULL, event TEXT NOT NULL, PRIMARY KEY(runId,seq)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS sources(
          runId TEXT REFERENCES runs(id), id TEXT PRIMARY KEY, source TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS sources_run ON sources(runId);
        CREATE TABLE IF NOT EXISTS catalog(
          runId TEXT REFERENCES runs(id), id TEXT, info TEXT NOT NULL, PRIMARY KEY(runId,id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS deliveries(
          runId TEXT REFERENCES runs(id), attempt TEXT, callId TEXT, sourceId TEXT, detail TEXT NOT NULL,
          PRIMARY KEY(runId,attempt,callId,sourceId)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS deliveries_source ON deliveries(sourceId);
        CREATE TABLE IF NOT EXISTS executions(
          runId TEXT REFERENCES runs(id), requestId TEXT PRIMARY KEY, executionId TEXT, dbName TEXT,
          structured INTEGER NOT NULL, settled INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS executions_run ON executions(runId,settled);
      `);
      const columns = this.db.prepare("PRAGMA table_info(runs)").all();
      if (!columns.some(({ name }) => name === "mode")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN mode TEXT CHECK(mode IS NULL OR mode='enterprise')");
      }
      if (!columns.some(({ name }) => name === "pendingContent")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN pendingContent TEXT");
      }
      if (!columns.some(({ name }) => name === "background")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN background INTEGER NOT NULL DEFAULT 0 CHECK(background IN (0,1))");
      }
      if (!columns.some(({ name }) => name === "pinned")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1))");
      }
      if (!columns.some(({ name }) => name === "deleted")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1))");
      }
      if (!columns.some(({ name }) => name === "entry")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN entry TEXT CHECK(entry IN ('retained','removed'))");
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS runs_visible ON runs(scope,owner,background,deleted,startedAt DESC);
        CREATE INDEX IF NOT EXISTS runs_state ON runs(scope,state);
      `);
      this.knowledge = new KnowledgeStore(this.db, this.scope, this.now, {
        available: (origin, scope, owner, run) => !!this.originRow(origin, scope, owner, run),
        open: (origin, scope, owner, run) => this.openOrigin(origin, scope, owner, run),
      });
      this.learning = new LearningStore(this.db, this.scope, this.now, {
        atomic: (operation) => this.commit(operation),
        currentAccess: () => this.hasCurrentAccess(),
        findRun: (owner, id) => this.internalRun(owner, id),
        visible: (run) => this.canOpen(run),
        allowedOrigin: (run, origin) => this.learningOriginAllowed(run, origin),
        claim: (task, inherited) => this.claimLearning(task, inherited),
        stop: (run) => { this.requestStop(run); },
        evidence: (run) => this.learningEvidence(run),
        source: async (run, origin) => (await this.learningMaterial(run, { ref: origin.ref ?? "", origin }))?.text,
        citations: (run) => this.knowledge.citations(run),
        answer: async (run) => {
          const position = positionOf(run);
          return position && await readPiLearningAnswer(this.file(run), position);
        },
      });
      this.observer = new ObserverStore(this.db, this.scope, this.now, {
        atomic: (operation) => this.commit(operation),
        currentAccess: () => this.hasCurrentAccess(),
        findRun: (owner, id) => this.internalRun(owner, id),
        visible: (run) => this.canOpen(run),
        allowedOrigin: (run, origin) => this.learningOriginAllowed(run, origin),
        claim: (task) => this.claimObserver(task),
        interrupt: (run) => this.finish(run, run.state === "stopping" ? "stop_unconfirmed" : "interrupted", "observer_interrupted", true),
      });
      this.searchIndex = new HistoryIndex(this.db);
      this.discardRevokedDrafts();
      this.ready = this.reconcile();
    } catch (error) {
      this.lock.close();
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
    this.lock.close();
  }

  get isClosed() { return this.closed; }

  private commit<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private discardRevokedDrafts() {
    this.commit(() => {
      // Only affected unpublished work is fenced. Ordinary recovery and
      // published history retain their existing authorization semantics.
      const candidates = "SELECT id FROM runs WHERE scope<>? AND state<>'published'";
      this.db.prepare(`UPDATE runs SET state=CASE
        WHEN state='stopping' THEN 'stop_unconfirmed'
        WHEN EXISTS (SELECT 1 FROM executions e WHERE e.runId=runs.id AND e.settled=0) THEN 'execution_unconfirmed'
        ELSE 'interrupted' END,
        code=COALESCE(code,'knowledge_unavailable'),blocked=1,attachment=NULL,resultId=NULL,viewSourceId=NULL
        WHERE scope<>? AND state IN ${inProgress} AND (
          background=1 OR EXISTS (SELECT 1 FROM learning_plans p WHERE p.originRunId=runs.id AND p.status='draft')
          OR EXISTS (SELECT 1 FROM knowledge_drafts k WHERE k.runId=runs.id)
        )`).run(this.scope);
      this.db.prepare(`DELETE FROM knowledge_drafts WHERE runId IN (${candidates})`).run(this.scope);
      for (const table of ["sources", "catalog", "deliveries"] as const) {
        this.db.prepare(`DELETE FROM ${table} WHERE runId IN (
          SELECT id FROM runs WHERE scope<>? AND state<>'published' AND (background=1 OR code='knowledge_unavailable')
        )`).run(this.scope);
      }
      this.learning.invalidatePreviousScopes();
      this.observer.invalidatePreviousScopes();
    });
  }

  private index(run: StoredRun, source: ReadSource) {
    if (source.kind.startsWith("knowledge_") || source.kind === "memory_catalog" || source.kind === "memory_selection" || source.kind === "memory_search") return;
    this.db.prepare("INSERT INTO catalog(runId,id,info) VALUES(?,?,?)")
      .run(run.id, source.id, JSON.stringify(sourceInfo(source)));
  }

  cookieKey() {
    return createHmac("sha256", this.key).update("owner-cookie").digest();
  }

  hasCurrentAccess() {
    try {
      return !this.closed && this.scope === currentScope(this.key);
    } catch {
      return false;
    }
  }

  // A remote status check can be slow. Only operations addressing the
  // affected tree need to wait for its startup inspection.
  async settled(run: StoredRun) {
    await this.recovering.get(run.tree);
    return this.byId(run.owner, run.id)!;
  }

  reference(run: StoredRun) {
    const accessToken = createHmac("sha256", this.key).update(JSON.stringify(["run", run.owner, run.id])).digest("base64url");
    return { runId: run.id, accessToken };
  }

  file(run: StoredRun) {
    if (!isRecoveryRef(run.tree)) throw new Error("会话位置错误。");
    return join(this.dir, run.tree + ".sqlite");
  }

  byRef(owner: string, ref: string) {
    return this.db.prepare(`SELECT ${projection} FROM runs WHERE scope=? AND owner=? AND ref=? AND background=0`)
      .get(this.scope, owner, ref) as StoredRun | undefined;
  }

  byId(owner: string, id: string) {
    const run = this.internalRun(owner, id);
    if (run && !run.background) return run;
  }

  private internalRun(owner: string, id: string) {
    return this.db.prepare(`SELECT ${projection} FROM runs WHERE scope=? AND owner=? AND id=?`)
      .get(this.scope, owner, id) as StoredRun | undefined;
  }

  private parent(run: StoredRun) {
    const parent = run.parentId ? this.byId(run.owner, run.parentId) : undefined;
    if (parent && !parent.deleted && parent.tree === run.tree && positionOf(parent)) return parent;
  }

  private hasChild(run: StoredRun) {
    return !!this.db.prepare("SELECT 1 FROM runs WHERE parentId=? AND deleted=0 LIMIT 1").get(run.id);
  }

  private isSessionEntry(run: StoredRun) {
    if (run.entry) return run.entry === "retained";
    // A hidden continuation still needs its ancestors but cannot displace
    // the last accessible turn in the owner's directory.
    return !this.db.prepare(`SELECT 1 FROM runs r WHERE parentId=? AND ${visibleInHistory} LIMIT 1`).get(run.id);
  }

  private directoryEntry({ ref, title, startedAt, tree, mode, pinned }: StoredRun) {
    return { ref, title, startedAt, readOnly: this.readOnly(tree),
      ...(mode ? { mode } : {}), ...(pinned ? { pinned: true as const } : {}) };
  }

  directory(owner: string) {
    return sessionEntries(this.visibleRuns(owner, true)).map((run) => this.directoryEntry(run));
  }

  pinSession(owner: string, ref: string, pinned: boolean) {
    const run = this.byRef(owner, ref);
    if (!run || !this.canOpen(run)) return "session_unavailable";
    if (run.entry === "removed") return "session_unavailable";
    if (!this.isSessionEntry(run)) return "session_stale";
    this.db.prepare("UPDATE runs SET pinned=? WHERE id=?").run(Number(pinned), run.id);
    return "ok";
  }

  deleteSession(owner: string, ref: string) {
    const run = this.byRef(owner, ref);
    if (run?.deleted || run?.entry === "removed") return { code: "session_deleted" as const };
    if (!run || !this.canOpen(run)) return { code: "session_unavailable" as const };
    if (!this.isSessionEntry(run)) return { code: "session_stale" as const };
    if (this.recovering.has(run.tree) || run.state === "pending" || run.state === "running" || run.state === "stopping") {
      return { code: "session_busy" as const };
    }
    return this.commit(() => {
      const removed: { id: string; ref: string }[] = [];
      if (this.hasChild(run)) {
        // The user removed this directory entry. Its child still uses the turn.
        this.db.prepare("UPDATE runs SET entry='removed',pinned=0 WHERE id=?").run(run.id);
        return { removed };
      }
      const hide = this.db.prepare("UPDATE runs SET deleted=1,pinned=0,entry=NULL WHERE id=?");
      // Keep shared turns, published knowledge origins and Pi's own messages.
      // The directory owns which parts of the graph are accessible as history.
      for (let current: StoredRun | undefined = run; current; current = this.parent(current)) {
        if (current.id !== run.id && (current.entry === "retained" || this.hasChild(current))) break;
        hide.run(current.id);
        this.searchIndex.forget(current.id);
        removed.push({ id: current.id, ref: current.ref });
      }
      this.observer.cancelForRuns(removed.map(({ id }) => id));
      return { removed };
    });
  }

  private visibleRuns(owner: string, pinnedFirst = false) {
    return this.db.prepare(`SELECT ${projection} FROM runs r WHERE scope=? AND owner=? AND ${visibleInHistory}
      ORDER BY ${pinnedFirst ? "pinned DESC," : ""}startedAt DESC,rowid DESC`).all(this.scope, owner) as StoredRun[];
  }

  private isDeleted(run: StoredRun) {
    // Cached run records can predate a deletion in another tab.
    return !!run.deleted || !run.background && !!this.db.prepare("SELECT 1 FROM runs WHERE id=? AND deleted=1").get(run.id);
  }

  canOpen(run: StoredRun) {
    return this.hasCurrentAccess() && !this.isDeleted(run) && !this.knowledge.blocked(run);
  }

  canReplay(run: StoredRun) {
    return this.hasCurrentAccess() && !this.isDeleted(run) && !this.knowledge.blocked(run, true);
  }

  private forgetDenied(id: string) {
    const affected = this.db.prepare(`SELECT DISTINCT r.id FROM runs r JOIN knowledge_uses u ON r.id=u.runId
      JOIN knowledge_denials d ON d.id=u.id AND d.scope=r.scope
      WHERE r.scope=? AND u.id=? AND d.owner IN ('',r.owner)`).all(this.scope, id);
    for (const row of affected) this.searchIndex.forget(String(row.id));
  }

  changeKnowledge(owner: string, id: string, change: KnowledgeChange) {
    this.commit(() => {
      const version = this.knowledge.change(owner, id, change);
      if (version) this.learning.knowledgeEvent(owner, id, version.version, version.scope);
      if (change.action === "delete" || change.action === "exclude" || change.action === "withdraw") {
        this.forgetDenied(id);
        this.learning.invalidate();
      }
    });
  }

  citationData(run: StoredRun) {
    const knowledge = this.knowledge.citations(run);
    const learning = this.learning.citations(run);
    return { ...(knowledge.length ? { knowledge } : {}), ...(learning.length ? { learning } : {}) };
  }

  // Resolve only archive capabilities visible in this turn. A search alias
  // is pinned to its original publication, not to the result list or excerpt.
  private async resolveOrigin(archive: OriginArchive, ref: string, field: OriginField): Promise<Origin | undefined> {
    const source = await archive.readSource?.(ref);
    if (!source) return;
    // An accessible discovery receipt can identify its contract without
    // treating a guessed or denied ref as an existing resource.
    if (field === "noteId") {
      throw new KnowledgeError("knowledge_invalid", "noteId 需要获准笔记的 id，可从 knowledge_search 的条目取得。");
    }
    switch (source.kind) {
      case "repo_search":
      case "repo_trace":
        throw new KnowledgeError("knowledge_invalid", field + " 是 " + source.kind + " 的仓库检索回执。请用 repo_read 打开匹配原件，再填写它返回的 ref。");
      case "schema_databases":
      case "schema_search":
        throw new KnowledgeError("knowledge_invalid", field + " 是数据库目录回执。请用 schema_describe 取得表结构原件，再填写它返回的 ref。");
      case "knowledge_search":
        throw new KnowledgeError("knowledge_invalid", field + " 是知识检索回执。请填写获准笔记的 id，或填写 knowledge_read 返回的原件 ref。");
      case "memory_search":
        throw new KnowledgeError("knowledge_invalid", field + " 是历史检索回执。请填写单件原件的 ref，例如 matches 中的 ref。");
      case "memory_catalog":
        throw new KnowledgeError("knowledge_invalid", field + " 是资料目录。请填写其中可引用原件的 ref。");
    }
    const data = source.data as { metadata?: { path?: string; citation?: string; objects?: string[] };
      knowledge?: KnowledgeSource["note"] } | undefined;
    if (source.kind === "knowledge_read" && data?.knowledge) {
      const { id, version, source: index } = data.knowledge;
      return { kind: "knowledge", label: "知识笔记 · 版本 " + version, note: { id, version, source: index } };
    }
    let id = ref;
    if (ref.startsWith("search-")) {
      const [search, offset] = ref.split("/");
      const item = this.db.prepare("SELECT source FROM sources WHERE id=?").get(search);
      if (!item) return;
      const snapshot = (JSON.parse(String(item.source)) as ReadSource).data as SearchSnapshot;
      const turn = snapshot.turns[Number(offset)];
      const target = turn && references(search, Number(offset), turn).find((r) => r.ref === ref);
      if (!target || target.kind !== source.kind) return;
      id = target.id;
    }
    if (source.kind === "user" || source.kind === "assistant") {
      return { kind: source.kind === "user" && archive.knowledge?.mode === "enterprise" ? "question" : "message",
        run: id.split("/")[0], ref: id, label: source.kind === "user" ? "用户原话" : "历史回答" };
    }
    if (source.kind === "result") return { kind: "result", run: id.split("/")[0], ref: id, label: "查询结果附件" };
    const row = this.db.prepare("SELECT runId FROM sources WHERE id=?").get(id);
    if (!row) return;
    const pointer = { run: String(row.runId), ref: id };
    if (source.kind === "repo_read") {
      return { ...pointer, kind: "repository", label: data?.metadata?.citation ?? data?.metadata?.path ?? "仓库资料" };
    }
    if (source.kind === "schema_describe") {
      return { ...pointer, kind: "schema", label: data?.metadata?.objects?.join("、") || "表结构" };
    }
    if (source.kind === "validate_result") return { ...pointer, kind: "result", label: "查询结果" };
  }

  private questionOrigin(run: StoredRun): Origin | undefined {
    if (run.background) {
      const task = this.learning.forRun(run);
      return task?.selections.find(({ origin }) => origin.kind === "question" && origin.run === task.anchorRunId)?.origin;
    }
    return { kind: "question", label: run.mode ? "企业知识会话 · 用户原话" : "用户原话", run: run.id, ref: run.id + "/user" };
  }

  private learningOriginAllowed(run: StoredRun, origin: Origin) {
    if (origin.run) {
      const row = this.originRow(origin, run.mode ?? "personal", run.owner, run);
      return !!row && this.canOpen(row);
    }
    return this.knowledge.learningOriginAllowed(run, origin);
  }

  private async learningMaterial(run: StoredRun, { origin, ref }: LearningSelection): Promise<ReadSource | undefined> {
    if (!this.learningOriginAllowed(run, origin)) return;
    if (origin.note) return this.knowledge.learningMaterial(run, origin, ref);
    const row = this.originRow(origin, run.mode ?? "personal", run.owner, run);
    if (!row) return;
    const id = ref || origin.ref || row.id + "/user";
    if (origin.kind === "question" || origin.kind === "message") {
      const text = await this.openOrigin(origin, run.mode ?? "personal", run.owner, run);
      if (text === undefined || !this.learningOriginAllowed(run, origin)) return;
      return { ...original(row, origin.ref === row.id + "/assistant" ? "assistant" : "user", text), id };
    }
    if (origin.ref === row.id + "/result") {
      const [result] = attachments(row, this.attachment(row).result);
      return result && { ...result, id };
    }
    const stored = this.db.prepare("SELECT source FROM sources WHERE id=? AND runId=?").get(origin.ref!, row.id);
    if (stored) return { ...(JSON.parse(String(stored.source)) as ReadSource), id };
  }

  private learningEvidence(run: StoredRun) {
    const deliveryRefs = this.db.prepare(`
      WITH RECURSIVE sent(ref,start,end) AS (
        SELECT sourceId,json_extract(detail,'$.start'),json_extract(detail,'$.end')
        FROM deliveries WHERE runId=? AND json_extract(detail,'$.status')='responded'
          AND json_extract(detail,'$.end')>json_extract(detail,'$.start')
      ), material(ref) AS (
        SELECT ref FROM sent
        UNION
        SELECT json_extract(span.value,'$.ref') FROM sent d JOIN sources s ON s.id=d.ref AND s.runId=?
          JOIN json_each(s.source,'$.data.messageSpans') span
        WHERE NOT EXISTS (SELECT 1 FROM catalog c WHERE c.id=s.id AND c.runId=s.runId)
          AND json_extract(span.value,'$.start')<json_extract(span.value,'$.end')
          AND d.start<json_extract(span.value,'$.end') AND d.end>json_extract(span.value,'$.start')
        UNION
        SELECT json_extract(s.source,'$.data.parentRef') FROM material m JOIN sources s ON s.id=m.ref AND s.runId=?
        WHERE NOT EXISTS (SELECT 1 FROM catalog c WHERE c.id=s.id AND c.runId=s.runId)
          AND json_extract(s.source,'$.kind')='memory_selection' AND json_type(s.source,'$.data.parentRef')='text'
          AND json_type(s.source,'$.data.messageSpans') IS NULL
      ) SELECT ref FROM material ORDER BY ref`).all(run.id, run.id, run.id);
    const delivered = new Set(deliveryRefs.map(({ ref }) => String(ref)));
    const catalog = this.db.prepare("SELECT info FROM catalog WHERE runId=? AND id=?");
    const knowledge = this.db.prepare(`SELECT json_extract(source,'$.data.knowledge') AS target FROM sources
      WHERE runId=? AND id=? AND json_extract(source,'$.kind')='knowledge_read'`);
    const origins = deliveryRefs.flatMap(({ ref }): Origin[] => {
      const known = catalog.get(run.id, ref!);
      if (!known) {
        const target = knowledge.get(run.id, ref!)?.target;
        if (typeof target !== "string") return [];
        const { id, version, source: index } = JSON.parse(target) as NonNullable<KnowledgeSource["note"]>;
        return [{ kind: "knowledge", label: "知识笔记 · 版本 " + version, note: { id, version, source: index } }];
      }
      const { kind, metadata } = JSON.parse(String(known.info)) as ReadSourceInfo;
      const data = metadata as { path?: string; citation?: string; objects?: string[] } | undefined;
      const pointer = { run: run.id, ref: String(ref) };
      switch (kind) {
        case "repo_read": return [{ ...pointer, kind: "repository", label: data?.citation ?? data?.path ?? "仓库资料" }];
        case "schema_describe": return [{ ...pointer, kind: "schema", label: data?.objects?.join("、") || "表结构" }];
        case "validate_result": return [{ ...pointer, kind: "result", label: "查询结果" }];
        default: return [];
      }
    });
    return { origins, delivered };
  }

  private originRow(origin: Origin, scope: KnowledgeScope, owner: string, run?: StoredRun) {
    if (!origin.run || !this.hasCurrentAccess()) return;
    const row = this.db.prepare(`SELECT ${projection} FROM runs WHERE scope=? AND id=?`)
      .get(this.scope, origin.run) as StoredRun | undefined;
    if (!row) return;
    if (scope === "enterprise") {
      if (row.mode !== "enterprise" || !["question", "repository", "schema"].includes(origin.kind)) return;
    } else if (row.owner !== owner || run?.mode === "enterprise") return;
    if (!positionOf(row) || !existsSync(this.file(row))) {
      if (run?.id !== row.id || row.owner !== owner || (row.state !== "running" && row.state !== "pending")) return;
    }
    if (!row.background && origin.kind === "question" && (!origin.ref || origin.ref === row.id + "/user")) return row;
    if (!row.background && origin.kind === "message" && (origin.ref === row.id + "/user" || origin.ref === row.id + "/assistant")) return row;
    if (origin.kind === "result" && origin.ref === row.id + "/result" && this.attachment(row).result) return row;
    const kind = origin.kind === "repository" ? "repo_read" : origin.kind === "schema" ? "schema_describe"
      : origin.kind === "result" ? "validate_result" : undefined;
    if (kind && origin.ref && this.db.prepare(`SELECT 1 FROM sources WHERE runId=? AND id=?
      AND json_extract(source,'$.kind')=? AND json_extract(source,'$.id')=id`).get(row.id, origin.ref, kind)) return row;
  }

  private async openOrigin(origin: Origin, scope: KnowledgeScope, owner: string, run?: StoredRun) {
    const row = this.originRow(origin, scope, owner, run);
    if (!row) return;
    if (origin.kind === "question" || origin.kind === "message") {
      const turn = await this.turn(row);
      if (!this.originRow(origin, scope, owner, run)) return;
      return origin.ref === row.id + "/assistant" ? turn.answer : turn.question;
    }
    if (origin.ref === row.id + "/result") return attachments(row, this.attachment(row).result)[0]?.text;
    const item = this.db.prepare("SELECT source FROM sources WHERE runId=? AND id=?").get(row.id, origin.ref!);
    if (item) return (JSON.parse(String(item.source)) as ReadSource).text;
  }

  private publishedAssets(row: StoredRun) {
    // Sort the catalog pointers before fetching the originals. Sorting the
    // joined JSON bodies can duplicate a large archived source in SQLite.
    const catalog = this.db.prepare(`SELECT id FROM catalog
      WHERE runId=? AND json_extract(info,'$.kind') IN
      ('schema_describe','schema_search','schema_databases','repo_read','repo_search','repo_trace') ORDER BY rowid`).all(row.id);
    const read = this.db.prepare("SELECT source FROM sources WHERE runId=? AND id=?");
    const sources: ReadSource[] = [];
    for (const { id } of catalog) {
      const original = read.get(row.id, id!);
      if (original) sources.push(JSON.parse(String(original.source)) as ReadSource);
    }
    const complete = sources.length === catalog.length;
    return { sources: sources.concat(attachments(row, this.attachment(row).result)), complete };
  }

  private availableCatalog(row: StoredRun) {
    // Published messages and result attachments come from Pi and the run.
    // A tool catalog entry alone cannot stand in for a missing original.
    return this.db.prepare(`SELECT c.info FROM catalog c WHERE c.runId=? AND
      (json_extract(c.info,'$.kind') IN ('user','assistant','result') OR
       (json_extract(c.info,'$.kind')='view' AND EXISTS (SELECT 1 FROM runs r
         JOIN sources v ON v.id=r.viewSourceId AND v.runId=r.id WHERE r.id=c.runId)) OR
       EXISTS (SELECT 1 FROM sources s WHERE s.runId=c.runId AND s.id=c.id))
      ORDER BY c.rowid`).all(row.id).map(({ info }) => JSON.parse(String(info)) as ReadSourceInfo);
  }

  private assetRefs(row: StoredRun) {
    return this.availableCatalog(row).flatMap(({ ref: id, kind, metadata }) => {
      if (!category(kind) || kind === "user" || kind === "assistant") return [];
      const names = kind === "schema_describe" && (metadata as { objects?: unknown })?.objects;
      const objects = Array.isArray(names) && names.every((item) => typeof item === "string") ? names : undefined;
      return [{ id, kind, ...(objects ? { objects } : {}) }];
    });
  }

  private historicalAsset(row: StoredRun, id: string, kind: string) {
    if (kind === "result" || kind === "view") {
      return attachments(row, this.attachment(row).result).find((asset) => asset.id === id && asset.kind === kind);
    }
    if (category(kind) !== "schema" && category(kind) !== "repository") return;
    const item = this.db.prepare("SELECT source FROM sources WHERE runId=? AND id=?").get(row.id, id);
    if (!item) return;
    const asset = JSON.parse(String(item.source)) as ReadSource;
    if (asset.kind === kind && asset.id === id) return asset;
  }

  private confirm(owner: string, run: StoredRun) {
    const current = this.byId(owner, run.id);
    if (!this.canOpen(run) || !current || !positionOf(current) || publication(current) !== publication(run)) {
      throw new Error("历史记录不可用。");
    }
  }

  private async findHistory(owner: string, input: MemoryQuery, messagesOnly: boolean, signal?: AbortSignal) {
    if (!this.hasCurrentAccess()) throw new Error("数据访问范围发生变化。");
    const { start, end } = memoryBounds(input);
    const all = this.visibleRuns(owner);
    const published = all.filter((row) => positionOf(row) && (!input.session || input.session === row.tree));
    const candidates = this.searchIndex.candidates(input.query, this.scope, owner);
    const groups = new Map<string, Array<{ run: StoredRun; lanes: Map<Lane, string> }>>();
    const lanes: Lane[] = messagesOnly || input.source === "user" || input.source === "assistant"
      ? ["messages"] : input.source ? ["attachments"] : ["messages", "attachments"];
    for (const run of published) {
      if (run.startedAt < start || run.startedAt >= end) continue;
      const selected = new Map(lanes.map((lane) => [lane, candidates(run, lane)] as const)
        .filter(([, decision]) => decision !== "skip"));
      if (!selected.size) continue;
      const group = groups.get(run.tree) ?? [];
      group.push({ run, lanes: selected });
      groups.set(run.tree, group);
    }
    const found = new Map<string, TurnMatch>(), originals = new Map<string, ReadSource>();
    let complete = true;
    for (const group of groups.values()) {
      signal?.throwIfAborted();
      const turns = await readPiTurns(this.file(group[0].run), group.map(({ run }) => positionOf(run)!)).catch(() => []);
      signal?.throwIfAborted();
      for (const [i, { run, lanes }] of group.entries()) {
        this.confirm(owner, run);
        const turn = turns[i];
        if (!turn) { complete = false; continue; }
        const matches: TurnMatch["matches"] = [];
        for (const [lane, decision] of lanes) {
          let sources: ReadSource[];
          let intact = true;
          try {
            if (lane === "messages") sources = messages(run, turn);
            else {
              const assets = this.publishedAssets(run);
              sources = assets.sources;
              if (!assets.complete) complete = intact = false;
            }
          } catch {
            complete = false;
            continue;
          }
          if (decision === "missing" && intact) this.searchIndex.replace(run, lane, sources);
          const hits = literalMatches(sources, input);
          for (const hit of hits) originals.set(hit.id, sources.find((source) => source.id === hit.id)!);
          matches.push(...hits);
        }
        if (matches.length) found.set(run.id, { run, matches });
      }
    }
    if (!this.hasCurrentAccess()) throw new Error("数据访问范围发生变化。");
    for (const match of found.values()) this.confirm(owner, match.run);
    // A branch with no match may still be referenced for a shared ancestor.
    // Filter the captured branches against the directory after the Pi reads.
    const captured = new Set(all.map(({ id }) => id));
    const current = this.visibleRuns(owner, messagesOnly).filter(({ id }) => captured.has(id));
    const scanned = new Set(published.map(({ id }) => id));
    const readable = current.filter(({ id }) => scanned.has(id));
    const hits = readable.flatMap((run) => found.get(run.id) ?? []);
    return { all: current, published: readable, hits, found, originals, complete };
  }

  async searchSessions(owner: string, query: string, signal?: AbortSignal) {
    const { all, found, originals, complete } = await this.findHistory(owner, { query }, true, signal);
    const rows = new Map(all.map((row) => [row.id, row]));
    const matches = sessionEntries(all).flatMap((leaf) => {
      if (!this.canOpen(leaf)) return [];
      // A later answer can quote an earlier correction. Keep each original
      // reachable at its own turn and role within the selected branch.
      const hits = ancestors(leaf, rows).flatMap((turn) => found.get(turn.id) ?? []);
      if (!hits.length) return [];
      const branch = this.directoryEntry(leaf);
      return hits.flatMap(({ run, matches }) => matches.map((match) => ({
        ...branch, matchedRef: run.ref, kind: match.kind, excerpt: excerpt(originals.get(match.id)!.text, match),
      })));
    });
    return { matches, complete };
  }

  // Search refs are namespaced by the search receipt in this branch. They
  // confer no access through an unrelated turn's raw message/result ID.
  private async readSearch(owner: string, source: ReadSource, id: string): Promise<ReadSource | undefined> {
    const snapshot = source.data as SearchSnapshot;
    // Rebuild labels only for the rows being shown. A missing dependency
    // invalidates this aggregate, never changes a saved ref's ordinal.
    const restoreAssets = (index: number, row: StoredRun) => {
      const available = new Map(this.assetRefs(row).map((asset) => [asset.id, asset]));
      const { assets } = snapshot.turns[index];
      for (const [i, target] of assets.entries()) {
        const current = available.get(target.id);
        if (current?.kind !== target.kind) return false;
        assets[i] = current;
      }
      return true;
    };
    const resolveTurn = (index: number) => {
      const turn = snapshot.turns[index];
      if (!turn) return;
      const row = this.byId(owner, turn.id);
      if (row && this.canOpen(row) && positionOf(row) && publication(row) === turn.publication) return row;
    };
    const readMessages = async (selected: StoredRun[]) => {
      const byTree = new Map<string, StoredRun[]>();
      for (const row of selected) {
        const group = byTree.get(row.tree) ?? [];
        group.push(row);
        byTree.set(row.tree, group);
      }
      const material = new Map<string, ReadSource>();
      for (const group of byTree.values()) {
        const turns = await readPiTurns(this.file(group[0]), group.map((run) => positionOf(run)!));
        for (const [i, row] of group.entries()) {
          this.confirm(owner, row);
          if (!turns[i]) return;
          for (const value of messages(row, turns[i]!)) material.set(value.id, value);
        }
      }
      return material;
    };
    if (id === source.id) {
      const rows: StoredRun[] = [];
      for (const index of snapshot.turns.keys()) {
        const row = resolveTurn(index);
        if (!row) return;
        rows.push(row);
      }
      const originals = await readMessages(snapshot.hits.map(({ turn }) => rows[turn]));
      if (!originals) return;
      for (const row of rows) this.confirm(owner, row);
      for (const { turn, locations } of snapshot.hits) {
        if (!restoreAssets(turn, rows[turn])) return;
        for (const { id, kind } of locations) {
          if (originals.has(id)) continue;
          const value = this.historicalAsset(rows[turn], id, kind);
          if (!value) return;
          originals.set(id, value);
        }
      }
      return { ...source, ...searchDocument(snapshot, rows, originals, id) };
    }
    const [, n, part, ...extra] = id.split("/");
    const index = Number(n);
    const row = resolveTurn(index);
    if (!row || String(index) !== n || !part || extra.length) return;
    if (part === "branch") {
      if (!snapshot.hits.some(({ branches }) => branches.includes(index))) return;
      const indices = new Map(snapshot.turns.map(({ id }, i) => [id, i]));
      const path = [...this.ancestors(row), row];
      if (path[0].parentId || path.some((r) => publication(r) !== snapshot.turns[indices.get(r.id)!]?.publication)) return;
      const material = await readMessages(path);
      if (!material) return;
      if (!path.every((r) => restoreAssets(indices.get(r.id)!, r))) return;
      const text = path.map((turn) => {
        const i = indices.get(turn.id)!;
        const sources = references(source.id, i, snapshot.turns[i]);
        const body = sources.slice(0, 2).map(({ kind, ref, id }) => `[${kind} ${ref}]\n${material.get(id)!.text}`);
        const related = sources.slice(2).map((item) => {
          const label = "objects" in item && item.objects ? " " + JSON.stringify(item.objects) : "";
          return `[${item.kind} ${item.ref}${label}]`;
        });
        return [new Date(turn.startedAt).toISOString(), ...body, ...related].join("\n");
      }).join("\n\n");
      return { id, text, kind: "memory_branch", completeness: "complete", toolCallId: source.toolCallId };
    }
    const location = references(source.id, index, snapshot.turns[index]).find((item) => item.ref === id);
    if (!location) return;
    const material = await readMessages([row]);
    if (!material) return;
    const original = material.get(location.id) ?? this.historicalAsset(row, location.id, location.kind);
    if (original && original.kind === location.kind) return { ...original, id, toolCallId: source.toolCallId };
  }

  readOnly(tree: string) {
    return this.recovering.has(tree) || !!this.db.prepare("SELECT 1 FROM runs WHERE tree=? AND blocked=1 LIMIT 1").get(tree);
  }

  claim(owner: string, ref: string, question: string, parent?: StoredRun, mode: StoredRun["mode"] = parent?.mode,
    { pinned, fork }: { pinned?: boolean; fork?: boolean } = {}, content: PiUserInput = question) {
    if (parent && (parent.background || parent.owner !== owner || !positionOf(parent) || this.readOnly(parent.tree) ||
      !this.canOpen(parent) || (parent.mode ?? null) !== (mode ?? null))) throw new Error("原回答无法续接。");
    const id = randomUUID();
    return this.commit(() => {
      // A normal reply advances the current directory entry. An explicit fork
      // from its tip retains that entry and starts with a separate title and pin.
      const latestParent = parent && this.byId(owner, parent.id);
      const currentEntry = latestParent && this.isSessionEntry(latestParent) ? latestParent : undefined;
      const continued = fork ? undefined : currentEntry;
      const title = continued?.title ?? Array.from(question).slice(0, 80).join("");
      this.db.prepare(`INSERT INTO runs(id,scope,owner,tree,ref,parentId,title,startedAt,state,pendingQuestion,pendingContent,mode,pinned)
        VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?,?)`).run(id, this.scope, owner, parent?.tree ?? id, ref,
        parent?.id ?? null, title, this.now(), question, serializePiInput(content), mode ?? null, Number(Boolean(pinned || continued?.pinned)));
      if (continued?.entry === "retained" || continued?.pinned) {
        this.db.prepare("UPDATE runs SET entry=NULL,pinned=0 WHERE id=?").run(continued.id);
      }
      if (fork && currentEntry && currentEntry.entry !== "retained") {
        this.db.prepare("UPDATE runs SET entry='retained' WHERE id=?").run(currentEntry.id);
      }
      const claimed = this.byId(owner, id)!;
      if (parent) this.knowledge.inherit(claimed, [parent]);
      this.learning.markForeground();
      return claimed;
    });
  }

  private claimLearning(task: LearningTask, inherited: StoredRun[]) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO runs(id,scope,owner,tree,ref,title,startedAt,state,mode,background)
      VALUES(?,?,?,?,?,?,?,'pending',?,1)`)
      .run(id, this.scope, task.owner, id, id, Array.from(task.input.topic).slice(0, 80).join(""),
        this.now(), task.scope === "enterprise" ? "enterprise" : null);
    const run = this.internalRun(task.owner, id)!;
    this.knowledge.inherit(run, inherited);
    return run;
  }

  private claimObserver(task: ObserverTask) {
    const id = randomUUID();
    this.db.prepare(`INSERT INTO runs(id,scope,owner,tree,ref,parentId,title,startedAt,state,mode,background)
      VALUES(?,?,?,?,?,?,?,?, 'pending', ?, 1)`).run(
      id, this.scope, task.owner, id, id, null, "观察会话", this.now(), task.scope === "enterprise" ? "enterprise" : null,
    );
    return this.internalRun(task.owner, id)!;
  }

  async queueObserver(source: StoredRun) {
    const current = this.internalRun(source.owner, source.id);
    if (!current || current.background || current.state !== "published" || !this.canOpen(current)) return;
    const archive: OriginArchive = {
      knowledge: { mode: current.mode === "enterprise" ? "enterprise" : "personal" },
      readSource: (ref: string) => this.publishedSource(current, ref),
    };
    const rows = [...this.ancestors(current), current];
    const refs = new Set<string>();
    const selections: LearningSelection[] = [];
    for (const row of rows) {
      for (const ref of [row.id + "/user", row.id + "/assistant"]) refs.add(ref);
      for (const item of this.availableCatalog(row)) refs.add(item.ref);
    }
    for (const ref of refs) {
      try {
        const origin = await this.resolveOrigin(archive, ref, "sources[0]");
        if (origin) selections.push({ ref, origin });
      } catch (error) {
        if (!(error instanceof KnowledgeError)) throw error;
      }
    }
    return this.observer.enqueue(current, selections);
  }

  private async publishedSource(run: StoredRun, ref: string): Promise<ReadSource | undefined> {
    const rows = [...this.ancestors(run), run];
    const row = rows.find((item) => ref.startsWith(item.id + "/"));
    if (!row) return;
    const kind = ref.slice(row.id.length + 1);
    if (kind === "user" || kind === "assistant") {
      const turn = await this.turn(row);
      return original(row, kind, kind === "user" ? turn.question : turn.answer);
    }
    const stored = this.db.prepare("SELECT source FROM sources WHERE runId=? AND id=?").get(row.id, ref);
    if (stored) return JSON.parse(String(stored.source)) as ReadSource;
    return attachments(row, this.attachment(row).result).find((item) => item.id === ref);
  }

  admitted(run: StoredRun, admission: PiAdmission) {
    const saved = this.db.prepare(`UPDATE runs SET conversationId=?,submissionId=?,
      state=CASE WHEN state='stopping' THEN state ELSE 'running' END WHERE id=? AND state IN ('pending','stopping')`)
      .run(admission.conversationId, admission.submissionId, run.id);
    if (!saved.changes) throw new Error("未能确认会话受理位置。");
  }

  requestStop(run: StoredRun) {
    return !!this.db.prepare("UPDATE runs SET state='stopping' WHERE id=? AND state IN ('running','pending')").run(run.id).changes;
  }

  progress(run: StoredRun, event: MvpEvent) {
    // Only pre-projected progress is journaled. Terminal content is read
    // through the publication pointer, never from a buffered model message.
    this.db.prepare("INSERT INTO progress(runId,seq,event) VALUES(?,?,?)").run(run.id, event.id, JSON.stringify(event));
  }

  private attachment(run: StoredRun): Attachment {
    const row = this.db.prepare("SELECT attachment,resultId,viewSourceId FROM runs WHERE id=? AND owner=? AND scope=?")
      .get(run.id, run.owner, this.scope);
    if (!row) throw new Error("无权访问该附件。");
    const value: Attachment = row.attachment ? JSON.parse(String(row.attachment)) : { evidence: [] };
    if ((value.result?.resultId ?? null) !== row.resultId || Boolean(value.hasView) !== Boolean(row.viewSourceId) || value.result?.openui !== undefined) {
      throw new Error("附件版本与绑定记录不符。");
    }
    if (row.viewSourceId) {
      const original = this.db.prepare("SELECT source FROM sources WHERE runId=? AND id=?").get(run.id, row.viewSourceId);
      const view: ReadSource | undefined = original && JSON.parse(String(original.source));
      const metadata = view?.data && typeof view.data === "object" && !Array.isArray(view.data) ? view.data.metadata : undefined;
      if (!value.result || view?.kind !== "render_openui" || !view.text || !metadata ||
        typeof metadata !== "object" || Array.isArray(metadata) || metadata.resultId !== row.resultId) {
        throw new Error("视图原件与校验结果不匹配。");
      }
      value.result.openui = view.text;
    }
    return value;
  }

  publish(run: StoredRun, position: PiPosition, answer: string) {
    if (run.background || !this.canOpen(run)) return false;
    const current = this.byId(run.owner, run.id);
    if (!current || current.tree !== run.tree) return false;
    const published = positionOf(current);
    if (published) return published.conversationId === position.conversationId &&
      published.submissionId === position.submissionId && published.answerId === position.answerId;
    const { result } = this.attachment(run);
    if (!answer.trim() && !result?.openui) return false;
    if (result && (!result.validation?.ok || !result.resultId || !result.complete || result.rowCount !== result.rows.length)) return false;
    if (this.unconfirmed(run)) return false;
    return this.commit(() => {
      const saved = this.db.prepare(`UPDATE runs SET state='published',pendingQuestion=NULL,
        answerId=?,waitMs=? WHERE id=? AND state='running' AND conversationId=? AND submissionId=?`)
        .run(position.answerId, this.elapsed(run), run.id, position.conversationId, position.submissionId);
      if (!saved.changes) return false;
      const changes = this.knowledge.publish(run);
      for (const change of changes) {
        if (change.withdrawn) this.forgetDenied(change.id);
        this.learning.knowledgeEvent(run.owner, change.id, change.version, change.scope);
      }
      this.learning.publish(run);
      if (changes.some(({ withdrawn }) => withdrawn)) this.learning.invalidate();
      const turn = { question: current.pendingQuestion!, answer };
      for (const source of [...messages(run, turn), ...attachments(run, result)]) this.index(run, source);
      return true;
    });
  }

  publishLearning(run: StoredRun, position: PiPosition, answer: string) {
    if (!run.background || !answer.trim()) return false;
    return this.commit(() => {
      const current = this.internalRun(run.owner, run.id);
      const task = current && this.learning.forRun(current);
      if (!current || !task || current.tree !== run.tree) return false;
      const published = positionOf(current);
      if (published) {
        return this.learning.authorized(task.id) && published.conversationId === position.conversationId &&
          published.submissionId === position.submissionId && published.answerId === position.answerId;
      }
      if (!this.learning.canRun(task.id) || this.unconfirmed(run)) return false;
      const { result } = this.attachment(run);
      if (result && (!result.validation?.ok || !result.resultId || !result.complete || result.rowCount !== result.rows.length)) return false;
      const updated = this.db.prepare(`UPDATE runs SET state='published',answerId=?,waitMs=?
        WHERE id=? AND state='running' AND conversationId=? AND submissionId=?`)
        .run(position.answerId, this.elapsed(run), run.id, position.conversationId, position.submissionId);
      if (!updated.changes) return false;
      const changes = this.knowledge.publish(run);
      for (const change of changes) {
        if (change.withdrawn) this.forgetDenied(change.id);
      }
      const next = this.learning.publish(run);
      this.learning.complete(run, next, changes.length > 0);
      if (changes.some(({ withdrawn }) => withdrawn)) this.learning.invalidate();
      return true;
    });
  }

  publishObserver(run: StoredRun, position: PiPosition) {
    if (!run.background) return false;
    return this.commit(() => {
      const current = this.internalRun(run.owner, run.id);
      const task = current && this.observer.forRun(current);
      if (!current || !task || current.tree !== run.tree || !this.observer.authorized(task.id)) return false;
      const published = positionOf(current);
      if (published) return published.conversationId === position.conversationId &&
        published.submissionId === position.submissionId && published.answerId === position.answerId;
      const updated = this.db.prepare(`UPDATE runs SET state='published',answerId=?,waitMs=?
        WHERE id=? AND state='running' AND conversationId=? AND submissionId=?`)
        .run(position.answerId, this.elapsed(run), run.id, position.conversationId, position.submissionId);
      if (!updated.changes) return false;
      this.knowledge.publish(run);
      this.db.prepare("UPDATE observer_jobs SET status='completed',updatedAt=? WHERE scope=? AND runId=?")
        .run(this.now(), this.scope, run.id);
      return true;
    });
  }

  finishObserver(run: StoredRun, status: "failed" | "interrupted") {
    if (!run.background) return;
    return this.commit(() => {
      const task = this.observer.forRun(run);
      const current = this.internalRun(run.owner, run.id);
      if (!task || !current || positionOf(current)) return;
      this.finish(run, status);
      this.db.prepare("UPDATE observer_jobs SET status=?,updatedAt=? WHERE scope=? AND runId=?")
        .run(status, this.now(), this.scope, run.id);
    });
  }

  finishLearning(run: StoredRun, status: LearningFinish, code?: string) {
    if (!run.background) return;
    return this.commit(() => {
      const task = this.learning.forRun(run);
      const current = this.internalRun(run.owner, run.id);
      if (!task || !current || positionOf(current)) return;
      if (task.status === "canceling" && status !== "canceled") status = "stop_unconfirmed";
      const saved = this.finish(run, status === "canceled" ? "stopped" : status, code);
      if (saved.state === "stop_unconfirmed" || saved.state === "execution_unconfirmed") status = "stop_unconfirmed";
      this.learning.finish(run, status);
    });
  }

  private elapsed(run: StoredRun) {
    return Math.max(0, this.now() - run.startedAt);
  }

  finish(run: StoredRun, state: Exclude<State, "pending" | "published" | "running" | "stopping">,
    code?: string, blocked = false) {
    const stop = state === "stopped" || state === "stop_unconfirmed";
    if (this.unconfirmed(run)) state = stop ? "stop_unconfirmed" : "execution_unconfirmed";
    const denied = blocked || state === "execution_unconfirmed" || state === "stop_unconfirmed";
    const saved = this.db.prepare(`UPDATE runs SET state=?,waitMs=?,code=?,blocked=?,attachment=NULL,resultId=NULL,viewSourceId=NULL
      WHERE id=? AND state IN ${inProgress} AND (state!='stopping' OR ?=1)`)
      .run(state, this.elapsed(run), code ?? null, Number(denied), run.id, Number(stop));
    if (saved.changes) {
      this.knowledge.discard(run);
      this.learning.discard(run);
      this.db.prepare("DELETE FROM sources WHERE runId=?").run(run.id);
      this.db.prepare("DELETE FROM catalog WHERE runId=?").run(run.id);
    }
    return this.internalRun(run.owner, run.id)!;
  }

  async turn(run: StoredRun): Promise<PiTurn> {
    const position = positionOf(run);
    if (!position) {
      const content = parsePiInput(run.pendingContent);
      return { question: run.pendingQuestion ?? "", answer: "", ...(content === undefined ? {} : { content }) };
    }
    const [entry] = await readPiTurns(this.file(run), [position]);
    if (!entry) throw new Error("会话原文不可用。");
    return entry;
  }

  private transcript(run: StoredRun, turn: PiTurn): PublishedRecovery {
    const { result, evidence } = this.attachment(run);
    return { question: turn.question, answer: turn.answer.trim(), evidence, openui: result?.openui, ...this.citationData(run) };
  }

  async events(run: StoredRun, turn?: PiTurn): Promise<MvpEvent[]> {
    this.assertVisible(run, true);
    const rows = this.db.prepare("SELECT event FROM progress WHERE runId=? ORDER BY seq").all(run.id);
    const events: MvpEvent[] = rows.map(({ event }) => JSON.parse(String(event)));
    if (!events.length) events.push({ id: 1, type: "run.started", data: { runId: run.id } });
    const push = (type: string, data: Record<string, unknown>) => events.push({ id: events.length + 1, type, data });
    if (run.state === "published") {
      const { result, evidence } = this.attachment(run);
      if (result?.openui) {
        const { openui, resultId, columns, rowCount, complete } = result;
        push("view.ready", { openui, result: { resultId, columns, rowCount, complete, evidence } });
      }
      push("run.completed", { answer: (turn ?? await this.turn(run)).answer.trim(), evidence, ...this.citationData(run) });
    } else if (!["running", "pending", "stopping"].includes(run.state)) {
      const terminal = failureEvent(run);
      push(terminal.type, terminal.data);
    }
    this.assertVisible(run, true);
    return events;
  }

  private assertVisible(run: StoredRun, receipt = false) {
    if (run.background || !(receipt ? this.canReplay(run) : this.canOpen(run))) throw new KnowledgeError("knowledge_unavailable", "会话资料不可用。");
  }

  private ancestors(run: StoredRun, pageSize?: number) {
    const rows: StoredRun[] = [];
    for (let parent = this.parent(run); parent; parent = this.parent(parent)) {
      rows.push(parent);
      if (pageSize && rows.length >= pageSize) break;
    }
    return rows.reverse();
  }

  async history(run: StoredRun): Promise<RecoveryHistoryPage> {
    this.assertVisible(run);
    const rows = this.ancestors(run, 4);
    const turns = rows.length ? await readPiTurns(this.file(run), rows.map((item) => positionOf(item)!)) : [];
    this.assertVisible(run);
    const previous = rows.map((item, i) => {
      if (!turns[i]) throw new Error("历史回答不可用。");
      return { transcript: this.transcript(item, turns[i]!), startedAt: item.startedAt, waitMs: item.waitMs,
        ref: item.ref, hasParent: Boolean(item.parentId) };
    });
    return { previous, olderRef: rows.length && this.parent(rows[0]) ? rows[0].ref : undefined };
  }

  async snapshot(run: StoredRun) {
    const history = await this.history(run);
    // Recheck the terminal state after asynchronous Pi reads.
    run = this.byId(run.owner, run.id)!;
    const parent = this.parent(run);
    const turn = await this.turn(run);
    this.assertVisible(run);
    const common = { ...history, run: this.reference(run), hasParent: Boolean(run.parentId), ...(run.mode ? { mode: run.mode } : {}),
      parent: parent && this.reference(parent), readOnly: this.readOnly(run.tree),
      question: turn.question, content: turn.content, startedAt: run.startedAt, waitMs: run.waitMs };
    return positionOf(run)
      ? { ...common, published: this.transcript(run, turn) }
      : { ...common, events: await this.events(run, turn),
        activeWaitMs: ["pending", "running", "stopping"].includes(run.state) ? this.elapsed(run) : null };
  }

  private unconfirmed(run: StoredRun) {
    return !!this.db.prepare("SELECT 1 FROM executions WHERE runId=? AND settled=0 LIMIT 1").get(run.id);
  }

  private recordQuery(run: StoredRun, receipt: QueryReceipt) {
    this.db.prepare(`INSERT INTO executions(runId,requestId,executionId,dbName,structured,settled)
      VALUES(?,?,?,?,?,?) ON CONFLICT(requestId) DO UPDATE SET executionId=COALESCE(excluded.executionId,executionId),
      settled=MAX(excluded.settled,settled) WHERE runId=excluded.runId`)
      .run(run.id, receipt.requestId, receipt.executionId ?? null, receipt.database ?? null, Number(receipt.structured), Number(receipt.settled));
  }

  private async recheckExecutions(run: StoredRun) {
    const pending = this.db.prepare("SELECT * FROM executions WHERE runId=? AND settled=0 AND structured=1").all(run.id);
    if (!pending.length) return;
    const client = new DbxMcpClient();
    try {
      for (const row of pending) {
        const receipt: QueryReceipt = { requestId: String(row.requestId), executionId: row.executionId as string ?? undefined,
          database: row.dbName as string ?? undefined, structured: true, settled: false };
        if (await client.inspectExecution(receipt).catch(() => false)) this.recordQuery(run, { ...receipt, settled: true });
      }
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private async reconcile() {
    this.db.exec(`DELETE FROM sources WHERE runId IN (SELECT id FROM runs WHERE state NOT IN ('published','running','pending','stopping'));
      DELETE FROM catalog WHERE runId IN (SELECT id FROM runs WHERE state NOT IN ('published','running','pending','stopping'))`);
    const unfinished = this.db.prepare(`SELECT ${projection} FROM runs WHERE scope=? AND background=0 AND (state IN ${inProgress} OR
      (state='execution_unconfirmed' AND EXISTS (SELECT 1 FROM executions WHERE runId=runs.id AND structured=1 AND settled=0)))`)
      .all(this.scope) as StoredRun[];
    const trees = new Map<string, StoredRun[]>();
    for (const run of unfinished) {
      const runs = trees.get(run.tree) ?? [];
      runs.push(run);
      trees.set(run.tree, runs);
    }
    for (const [tree, runs] of trees) {
      const work = this.reconcileTree(runs).finally(() => this.recovering.delete(tree));
      this.recovering.set(tree, work);
    }
    await Promise.all(this.recovering.values());
  }

  private async reconcileTree(runs: StoredRun[]) {
    for (const run of runs) {
      try {
        await this.recheckExecutions(run);
        if (run.state === "stopping") {
          this.finish(run, "stop_unconfirmed");
          continue;
        }
        const record = existsSync(this.file(run)) ? await inspectPiRun(this.file(run), run.id) : undefined;
        if (run.state === "execution_unconfirmed") {
          // A later positive status receipt can release an isolated tree.
          // No reconstruction of unpublished output from a new query.
          if (!this.unconfirmed(run) && record?.treeWritable) {
            this.db.prepare("UPDATE runs SET state='interrupted',code='interrupted',blocked=0 WHERE id=?").run(run.id);
          }
          continue;
        }
        if ((record?.state === "empty" || !record) && run.state === "pending" && !this.unconfirmed(run)) {
          // Nothing was submitted. Only an explicit, identical POST may
          // claim this empty branch again. Reading it never starts work.
          this.finish(run, "interrupted", "not_admitted");
          continue;
        }
        if (run.state === "pending" && record && record.state !== "empty") this.admitted(run, record.admission);
        if (record?.state === "unanswered" && record.reason === "model_output_limit") {
          this.finish(run, "failed", record.reason, record.treeBusy);
          continue;
        }
        if (record?.state === "done" && record.position && record.question === run.pendingQuestion &&
          samePiInput(record.content ?? record.question, parsePiInput(run.pendingContent) ?? run.pendingQuestion)) {
          if (this.publish(run, record.position, record.answer)) continue;
        }
        if (record?.state === "pending" && record.question === run.pendingQuestion &&
          samePiInput(record.content ?? record.question, parsePiInput(run.pendingContent) ?? run.pendingQuestion) && this.hasCurrentAccess()) {
          const current = this.byId(run.owner, run.id);
          const sent = this.db.prepare("SELECT 1 FROM executions WHERE runId=? LIMIT 1").get(run.id);
          // Close only an identifiable in-flight generation. Pi must confirm
          // its abort and an idle tree before we allow a fork of the parent.
          if (!sent && current?.state === "running" && current.conversationId === record.admission.conversationId &&
            current.submissionId === record.admission.submissionId &&
            await interruptPiGeneration(this.file(run), run.id, record.admission)) {
            this.finish(run, "interrupted", "interrupted");
            continue;
          }
        }
        this.finish(run, "interrupted", "interrupted", record?.treeBusy ?? true);
      } catch (error) {
        if (error instanceof KnowledgeError && run.state !== "stopping") {
          this.finish(run, "failed", error.code);
          continue;
        }
        this.finish(run, run.state === "stopping" ? "stop_unconfirmed" : "interrupted", "interrupted", true);
      }
    }
  }

  retryEmpty(run: StoredRun) {
    if (run.code !== "not_admitted" || this.readOnly(run.tree)) return false;
    return this.commit(() => {
      const updated = this.db.prepare(`UPDATE runs SET state='pending',code=NULL,startedAt=?,waitMs=0
        WHERE id=? AND state='interrupted' AND code='not_admitted'`).run(this.now(), run.id);
      if (!updated.changes) return false;
      this.db.prepare("DELETE FROM progress WHERE runId=?").run(run.id);
      this.learning.markForeground();
      return true;
    });
  }

  archive(run: StoredRun): TurnArchive {
    let groupedHistory: HistorySpan[] = [];
    const learningTask = () => run.background ? this.learning.forRun(run) : undefined;
    const observerTask = () => run.background ? this.observer.forRun(run) : undefined;
    const task = () => observerTask() ?? learningTask();
    const checkAccess = () => {
      if (!this.canOpen(run)) throw new KnowledgeError("knowledge_unavailable", "会话资料的访问权限发生变化。");
      if (run.background) {
        const linked = task();
        const valid = linked && ("wake" in linked
          ? !!linked.wake && ["running", "pausing", "paused"].includes(linked.status) && this.learning.authorized(linked.id)
          : ["running"].includes(linked.status) && this.observer.authorized(linked.id));
        if (!valid) {
          throw new KnowledgeError("knowledge_unavailable", "学习依据的访问权限发生变化。");
        }
      }
    };
    const allowed = () => {
      checkAccess();
      const active = this.internalRun(run.owner, run.id);
      if (!active || (active.state !== "running" && active.state !== "pending")) throw new Error("运行已结束。");
    };
    const explicit = () => task()?.selections ?? [];
    const explicitMaterials = async (messagesOnly = false) => {
      allowed();
      const sources: ReadSource[] = [];
      for (const selected of explicit()) {
        if (messagesOnly && selected.origin.kind !== "question" && selected.origin.kind !== "message") continue;
        const source = await this.learningMaterial(run, selected);
        if (source) sources.push(source);
      }
      allowed();
      return sources;
    };
    const listHistory = async (messagesOnly = false) => {
      allowed();
      if (run.background) {
        const selected = await explicitMaterials(messagesOnly);
        if (messagesOnly) {
          groupedHistory = historySpans(selected);
          return selected;
        }
        return selected.concat(this.db.prepare("SELECT source FROM sources WHERE runId=? ORDER BY rowid")
          .all(run.id).map(({ source }) => JSON.parse(String(source)) as ReadSource));
      }
      const rows = this.ancestors(run);
      const turns = await readPiTurns(this.file(run), rows.map((row) => positionOf(row)!));
      allowed();
      const sources = this.db.prepare("SELECT source FROM sources WHERE runId=? ORDER BY rowid");
      const history = rows.flatMap((row, index) => {
        const turn = turns[index];
        if (!turn) throw new Error("会话原文缺失。");
        if (messagesOnly) return messages(row, turn);
        return [...messages(row, turn), ...sources.all(row.id).map(({ source }) => JSON.parse(String(source)) as ReadSource),
          ...attachments(row, this.attachment(row).result)];
      });
      return messagesOnly ? history : history.concat(sources.all(run.id).map(({ source }) => JSON.parse(String(source)) as ReadSource));
    };
    const visibleRunIds = () => new Set([...this.ancestors(run), run].map(({ id }) => id));
    const visibleMessages = (refs: readonly string[]) => {
      allowed();
      if (run.background) {
        const messages = new Set(explicit().filter(({ origin }) => origin.kind === "question" || origin.kind === "message")
          .map(({ ref }) => ref));
        return refs.every((id) => messages.has(id));
      }
      const ids = new Set(this.ancestors(run).flatMap((row) => [row.id + "/user", row.id + "/assistant"]));
      return refs.every((id) => ids.has(id));
    };
    const read = async (source: ReadSource) => {
      if (source.kind === "knowledge_read" || source.kind === "knowledge_search") {
        if (!await this.knowledge.hydrate(run, source)) return;
        allowed();
      }
      const refs = messageRefs(source);
      if (refs) {
        if (!visibleMessages(refs)) return;
        const ids = new Set(refs);
        let entries: Map<string, ReadSource>;
        if (run.background) {
          entries = new Map((await explicitMaterials(true)).filter(({ id }) => ids.has(id)).map((entry) => [entry.id, entry]));
        } else {
          const rows = this.ancestors(run).filter((row) => ids.has(row.id + "/user") || ids.has(row.id + "/assistant"));
          const turns = await readPiTurns(this.file(run), rows.map((row) => positionOf(row)!));
          entries = new Map(rows.flatMap((row, index) =>
            turns[index] ? messages(row, turns[index]).map((entry) => [entry.id, entry] as const) : []));
        }
        allowed();
        if (refs.some((ref) => !entries.has(ref))) return;
        source.text = historyText(refs.map((ref) => entries.get(ref)!));
      }
      const recent = this.db.prepare(`SELECT runId,detail FROM deliveries WHERE sourceId=?
        AND json_extract(detail,'$.status')='responded' ORDER BY rowid DESC`).all(source.id);
      if (recent.length) {
        const visible = visibleRunIds();
        const match = recent.find(({ runId }) => visible.has(String(runId)));
        if (match) {
          const { start, end } = JSON.parse(String(match.detail));
          source.previousDelivery = { start, end, ...(end < source.text.length ? { next: end } : {}) };
        }
      }
      return source;
    };
    const archive: TurnArchive = {
      checkAccess, listHistory,
      searchHistory: run.mode === "enterprise" || run.background ? undefined : async (query, signal) => {
        allowed();
        const { published, hits, originals, complete } = await this.findHistory(run.owner, query, false, signal);
        allowed();
        const snapshot = pointers(published, hits, complete, (row) => this.assetRefs(row));
        const indexed = new Map(published.map((row) => [row.id, row]));
        const rows = snapshot.turns.map(({ id }) => indexed.get(id)!);
        this.knowledge.inherit(run, rows);
        return searchDocument(snapshot, rows, originals);
      },
      listSourceInfo: async () => {
        allowed();
        const selected = run.background ? (await explicitMaterials()).map(sourceInfo) : [];
        return selected.concat([...this.ancestors(run), run].flatMap((row) => this.availableCatalog(row)));
      },
      isHistoryVisible: visibleMessages,
      visibleStoredSources: (ids) => {
        allowed();
        // A stored search contains pointers, not a copy or a durable grant.
        // Replay follows the pointers and rechecks their publications.
        const owner = this.db.prepare("SELECT runId FROM sources WHERE id=?");
        const visible = visibleRunIds();
        const selected = new Set(explicit().map(({ ref }) => ref));
        return new Set(ids.filter((id) => selected.has(id) || !id.startsWith("search-") && !id.startsWith("knowledge-") &&
          visible.has(String(owner.get(id)?.runId))));
      },
      readSource: async (id) => {
        allowed();
        const selected = explicit().find(({ ref }) => ref === id);
        if (selected) {
          const original = await this.learningMaterial(run, selected);
          allowed();
          return original;
        }
        const [parentId, kind] = id.split("/");
        if (parentId.startsWith("search-")) {
          const receipt = this.db.prepare("SELECT runId,source FROM sources WHERE id=?").get(parentId);
          if (!receipt || !visibleRunIds().has(String(receipt.runId))) return;
          const pointers = JSON.parse(String(receipt.source)) as ReadSource;
          if (pointers.kind !== "memory_search") return;
          const located = await this.readSearch(run.owner, pointers, id);
          allowed();
          if (located) return read(located);
          return;
        }
        const stored = this.db.prepare("SELECT runId,source FROM sources WHERE id=?").get(id);
        if (stored?.runId === run.id) return read(JSON.parse(String(stored.source)) as ReadSource);
        const parent = this.ancestors(run).find((row) => row.id === (stored?.runId ?? parentId));
        if (!parent) return;
        if (stored) return read(JSON.parse(String(stored.source)) as ReadSource);
        const sources = kind === "user" || kind === "assistant" ? messages(parent, await this.turn(parent))
          : attachments(parent, this.attachment(parent).result);
        allowed();
        const item = sources.find((item) => item.id === id);
        if (item) return read(item);
      },
      saveReadSource: async (source) => {
        allowed();
        this.commit(() => {
          // Search hits and Pi messages are reconstructed from their original
          // references and offsets, including a one-line full message match.
          let data = source.data;
          if (run.background && source.kind === "memory_selection" && data && typeof data === "object" && !Array.isArray(data)) {
            const refs = messageRefs(source);
            if (refs?.length === groupedHistory.length && refs.every((ref, index) => ref === groupedHistory[index].ref)) {
              data = { ...data, messageSpans: groupedHistory };
            } else if (typeof data.parentRef === "string" && Array.isArray(data.lineRanges)) {
              const parent = this.db.prepare(`SELECT json_extract(s.source,'$.data.messageSpans') AS spans FROM sources s
                WHERE s.runId=? AND s.id=? AND NOT EXISTS (SELECT 1 FROM catalog c WHERE c.id=s.id AND c.runId=s.runId)`)
                .get(run.id, data.parentRef)?.spans;
              if (typeof parent === "string") {
                data = { ...data, messageSpans: projectHistorySpans(source.text, JSON.parse(parent) as HistorySpan[]) };
              }
            }
          }
          const derived = data && typeof data === "object" && !Array.isArray(data) &&
            (source.kind === "memory_selection" && Array.isArray(data.lineRanges) ||
             source.kind === "memory_catalog" && Array.isArray(data.catalogRefs));
          const stored = messageRefs(source) || source.kind === "memory_search" ||
            source.kind === "knowledge_read" || source.kind === "knowledge_search" || derived ? { ...source, data, text: "" } : source;
          this.db.prepare("INSERT INTO sources(id,runId,source) VALUES(?,?,?)").run(source.id, run.id, JSON.stringify(stored));
          this.index(run, source);
        });
      },
      recordReadAttempt: async (attempt) => {
        this.db.prepare(`INSERT OR REPLACE INTO deliveries(runId,attempt,callId,sourceId,detail) VALUES(?,?,?,?,?)`)
          .run(run.id, attempt.id, attempt.toolCallId, attempt.sourceId, JSON.stringify(attempt));
      },
      stageResult: (result, evidence, viewSourceId) => {
        if (Boolean(result?.openui) !== Boolean(viewSourceId)) throw new Error("缺少视图绑定。");
        // The view lives in its immutable tool source. Save the result and
        // both expected identities together, before Pi can finish the turn.
        const attachment = { evidence: recoveryEvidence(evidence), hasView: Boolean(viewSourceId),
          result: result && { ...result, openui: undefined } };
        this.db.prepare(`UPDATE runs SET attachment=?,resultId=?,viewSourceId=? WHERE id=? AND state IN ('running','pending')`)
          .run(JSON.stringify(attachment), result?.resultId ?? null, viewSourceId ?? null, run.id);
      },
      recordQuery: (receipt) => {
        if (receipt.unconfirmed) {
          this.commit(() => {
            this.recordQuery(run, receipt);
            this.db.prepare("UPDATE runs SET blocked=1 WHERE id=?").run(run.id);
          });
          return;
        }
        if (!receipt.settled && !receipt.executionId) {
          allowed();
          if (this.readOnly(run.tree)) throw new Error("原查询的执行状态待确认。");
        }
        this.recordQuery(run, receipt);
      },
      executionBlocked: () => this.readOnly(run.tree),
    };
    archive.knowledge = this.knowledge.tools(run,
      async (ref, field) => explicit().find((item) => item.ref === ref)?.origin ?? await this.resolveOrigin(archive, ref, field),
      allowed, () => this.questionOrigin(run));
    if (!observerTask()) archive.learning = {
      mode: run.background ? "background" : "foreground",
      plan: (input, callId) => this.learning.stage(run, input, callId, allowed, async (ref, field) => {
        if (ref === "question") {
          const origin = this.questionOrigin(run);
          return origin && { ref: origin.ref ?? origin.run! + "/user", origin };
        }
        if (ref === input.noteId && input.when === "knowledge_changed") {
          const origin = this.knowledge.pinLearningOrigin(run, ref);
          if (!origin) await this.resolveOrigin(archive, ref, "noteId");
          return origin && { ref, origin };
        }
        const selected = explicit().find((item) => item.ref === ref);
        const origin = selected?.origin ?? await this.resolveOrigin(archive, ref, field) ?? this.knowledge.pinLearningOrigin(run, ref);
        if (!origin) return;
        if (origin.note && !selected) {
          const pinned = this.knowledge.pinLearningOrigin(run, origin.note.id, origin.note.version, origin.note.source);
          return pinned && { ref, origin: pinned };
        }
        return { ref, origin };
      }),
      ...(run.background ? { sources: () => explicitMaterials() } : {}),
    };
    return archive;
  }
}

function messageRefs(source: ReadSource) {
  const data = source.data;
  if (source.kind !== "memory_selection" || !data || typeof data !== "object" || Array.isArray(data)) return;
  const refs = data.parentRefs;
  if (Array.isArray(refs) && refs.every((item): item is string => typeof item === "string")) return refs;
}

export function failureEvent(run: StoredRun): Pick<MvpEvent, "type" | "data"> {
  if (run.state === "stopped" || run.state === "stop_unconfirmed") {
    return { type: "run." + run.state, data: run.code === "knowledge_unavailable" ? { code: run.code } : {} };
  }
  const code = run.state === "execution_unconfirmed" ? run.state : run.code;
  const error = code === "execution_unconfirmed" ? "原查询可能正在执行。当前会话仅供查看，请在新会话中决定是否重查。"
    : code === "model_rate_limited" ? "模型服务返回 429。请检查可用额度，或等待限流解除后重试。"
    : code === "knowledge_conflict" ? "有人修改了同一条知识。本轮没有写入，请核对新版本。"
    : code === "knowledge_unavailable" ? "相关知识的访问权限发生变化，请开启新会话。"
    : run.state === "interrupted" ? "上次回答因服务中断而停止，本次没有重发查询。"
    : "查询失败，请检查服务连接和模型配置。";
  return { type: "run.failed", data: { code, error } };
}
