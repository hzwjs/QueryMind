import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { StoredRun } from "./conversationStore.ts";
import type { KnowledgeReceipt, KnowledgeTools, NoteQuery, NoteRead } from "./knowledgeContract.ts";
import type {
  KnowledgeChange, KnowledgeCitation, KnowledgeDetail, KnowledgeScope, KnowledgeSource, KnowledgeSummary, KnowledgeVersion,
} from "./knowledgeTypes.ts";
import type { ReadSource } from "./turnArchive.ts";

type Access = { owner: string; run?: StoredRun };
export type Origin = {
  kind: KnowledgeSource["kind"];
  label: string;
  run?: string;
  ref?: string;
  note?: KnowledgeSource["note"];
  // Only an explanation entered in the knowledge editor lives here.
  text?: string;
};
type Revision = KnowledgeVersion & {
  id: string;
  scope: KnowledgeScope;
  creator: string;
  title: string;
  path: string;
  body: string;
  appliesTo: string;
  sources: Origin[];
  depends: string[];
};
type OriginAccess = {
  available(origin: Origin, scope: KnowledgeScope, owner: string, run?: StoredRun): boolean;
  open(origin: Origin, scope: KnowledgeScope, owner: string, run?: StoredRun): Promise<string | undefined>;
};
export type OriginField = `sources[${number}]` | "noteId";
type SourceResolver = (ref: string, field: OriginField) => Promise<Origin | undefined>;

export class KnowledgeError extends Error {
  constructor(readonly code: "knowledge_conflict" | "knowledge_unavailable" | "knowledge_invalid", message: string) {
    super(message);
  }
}

function unavailable(): never {
  throw new KnowledgeError("knowledge_unavailable", "该知识或依据不存在，或当前没有访问权限。");
}
function invalid(message: string): never {
  throw new KnowledgeError("knowledge_invalid", message);
}
function required(value: unknown, key: string) {
  if (typeof value !== "string" || !value.trim()) invalid(key + " 需要非空文本。");
  return value;
}
function number(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalid(key + " 需要正整数。");
  return value;
}
function versionOf({ version, updatedAt, action, reason, restoredFrom }: Revision): KnowledgeVersion {
  return { version, updatedAt, action, reason, restoredFrom };
}
function summary(row: Revision, owner: string, excluded: boolean): KnowledgeSummary {
  return { id: row.id, version: row.version, title: row.title, scope: row.scope, path: row.path, updatedAt: row.updatedAt,
    status: row.action === "withdraw" ? "withdrawn" : "active", excluded, canDelete: row.creator === owner };
}
function publicSources(sources: Origin[]): KnowledgeSource[] {
  const counts = new Map<string, number>();
  for (const item of sources) counts.set(item.label, (counts.get(item.label) ?? 0) + 1);
  return sources.map(({ kind, label, note }, i) => ({
    kind, label: counts.get(label)! > 1 ? label + " · 来源 " + (i + 1) : label,
    index: i + 1, ...(note ? { note } : {}),
  }));
}

function matches(row: Revision, query: string) {
  const q = query.toLowerCase();
  return !q || [row.title, row.path, row.body, row.appliesTo].some((field) => field.toLowerCase().includes(q));
}
function reply(kind: string, text: string, value: KnowledgeReceipt["value"], data?: ReadSource["data"]): KnowledgeReceipt {
  return { value, source: { id: "knowledge-" + randomUUID(), kind, text, completeness: "complete", data } };
}
function toolError(error: unknown): KnowledgeReceipt {
  if (!(error instanceof KnowledgeError)) throw error;
  const value = { ok: false, code: error.code };
  return { value, text: JSON.stringify({ ...value, message: error.message }) };
}

// Versions share the publication transaction with the conversation directory.
// Agent tools receive a capability bound to their run, never an owner parameter.
export class KnowledgeStore {
  constructor(private db: DatabaseSync, private scope: string, private now: () => number, private origin: OriginAccess) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_versions(
        scope TEXT NOT NULL, id TEXT NOT NULL, version INTEGER NOT NULL, note TEXT NOT NULL,
        PRIMARY KEY(scope,id,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_drafts(
        runId TEXT NOT NULL REFERENCES runs(id), callId TEXT NOT NULL, id TEXT NOT NULL,
        version INTEGER NOT NULL, note TEXT NOT NULL, PRIMARY KEY(runId,callId), UNIQUE(runId,id,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS knowledge_uses(
        runId TEXT NOT NULL REFERENCES runs(id), id TEXT NOT NULL, version INTEGER NOT NULL,
        action TEXT NOT NULL, PRIMARY KEY(runId,id,version,action)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS knowledge_dependents ON knowledge_uses(id,runId);
      CREATE TABLE IF NOT EXISTS knowledge_denials(
        scope TEXT NOT NULL, owner TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope,owner,id)
      ) STRICT;
      DELETE FROM knowledge_drafts WHERE runId IN
        (SELECT id FROM runs WHERE state NOT IN ('running','pending','stopping'));
    `);
  }

  // Empty owner disables model use throughout the workspace. Withdrawal can
  // be reversed by its creator. Deletion removes the versions it would need.
  private excluded(owner: string, id: string) {
    return !!this.db.prepare("SELECT 1 FROM knowledge_denials WHERE scope=? AND owner=? AND id=?")
      .get(this.scope, owner, id);
  }

  private denied(owner: string, id: string) {
    return !!this.db.prepare("SELECT 1 FROM knowledge_denials WHERE scope=? AND owner IN ('',?) AND id=?")
      .get(this.scope, owner, id);
  }

  blocked(run: Pick<StoredRun, "id" | "owner">, receipt = false) {
    // The creator can receive the completion of their own withdrawal.
    // This exception never applies to search, history, forks, or model input.
    const exception = receipt ? `AND NOT (d.owner='' AND EXISTS (
      SELECT 1 FROM knowledge_uses w JOIN knowledge_versions v ON v.scope=d.scope AND v.id=w.id AND v.version=w.version
      WHERE w.runId=u.runId AND w.id=u.id AND w.action='withdraw' AND json_extract(v.note,'$.creator')=?
      AND w.version=(SELECT MAX(version) FROM knowledge_versions WHERE scope=d.scope AND id=w.id)
    ))` : "";
    return !!this.db.prepare(`SELECT 1 FROM knowledge_uses u JOIN knowledge_denials d ON u.id=d.id
      WHERE u.runId=? AND d.scope=? AND d.owner IN ('',?) ${exception} LIMIT 1`)
      .get(run.id, this.scope, run.owner, ...(receipt ? [run.owner] : []));
  }

  inherit(run: StoredRun, rows: StoredRun[]) {
    const inherit = this.db.prepare(`INSERT OR IGNORE INTO knowledge_uses(runId,id,version,action)
      SELECT ?,id,version,'inherited' FROM knowledge_uses WHERE runId=?`);
    for (const row of rows) {
      if (row.owner !== run.owner || this.blocked(row) || (run.mode === "enterprise" && row.mode !== run.mode)) unavailable();
      inherit.run(run.id, row.id);
    }
  }

  private use(run: StoredRun, entry: Revision, action: "seen" | KnowledgeCitation["action"]) {
    const insert = this.db.prepare("INSERT OR IGNORE INTO knowledge_uses(runId,id,version,action) VALUES(?,?,?,?)");
    insert.run(run.id, entry.id, entry.version, action);
    for (const id of entry.depends) insert.run(run.id, id, 0, "inherited");
  }

  private versions(access: Access, id: string) {
    const rows = this.db.prepare("SELECT note FROM knowledge_versions WHERE scope=? AND id=? ORDER BY version DESC")
      .all(this.scope, id);
    const drafts = access.run ? this.db.prepare("SELECT note FROM knowledge_drafts WHERE runId=? AND id=? ORDER BY version DESC")
      .all(access.run.id, id) : [];
    return [...drafts, ...rows].map(({ note }) => JSON.parse(String(note)) as Revision);
  }

  private permitted(access: Access, note: Revision, manage = false): boolean {
    if (note.scope === "personal" && (note.creator !== access.owner || access.run?.mode === "enterprise")) return false;
    if (!manage && this.denied(access.owner, note.id)) return false;
    if (note.depends.some((id) => this.denied(access.owner, id))) return false;
    return note.sources.every((item) => {
      if (item.note) {
        const versions = this.versions(access, item.note.id);
        const target = versions.find((v) => v.version === item.note!.version);
        return !!target && versions[0].action !== "withdraw" &&
          (note.scope === "personal" || target.scope === "enterprise") && this.permitted(access, target);
      }
      return item.kind === "correction" || this.origin.available(item, note.scope, access.owner, access.run);
    });
  }

  private find(access: Access, id: string, version?: number, manage = false) {
    const versions = this.versions(access, id);
    const latest = versions[0];
    if (!latest || !this.permitted(access, latest, manage)) unavailable();
    if (latest.action === "withdraw" && !(manage && latest.creator === access.owner)) unavailable();
    const entry = version === undefined ? latest : versions.find((v) => v.version === version);
    if (!entry || !this.permitted(access, entry, manage)) unavailable();
    return { latest, entry, versions };
  }

  private select(access: Access, query: NoteQuery, manage = false) {
    const ids = this.db.prepare(`SELECT DISTINCT id FROM knowledge_versions WHERE scope=?
      UNION SELECT id FROM knowledge_drafts WHERE runId=?`).all(this.scope, access.run?.id ?? "");
    return ids.flatMap(({ id }) => {
      const current = this.versions(access, String(id))[0];
      if (!current || !this.permitted(access, current, manage)) return [];
      if (current.action === "withdraw" && (!manage || current.creator !== access.owner)) return [];
      if (query.scope && query.scope !== current.scope) return [];
      if (query.path && current.path !== query.path && !current.path.startsWith(query.path + "/")) return [];
      if (manage && this.excluded(access.owner, current.id)) {
        const term = query.query.toLowerCase();
        return [current.title, current.path].some((value) => value.toLowerCase().includes(term)) ? [current] : [];
      }
      return matches(current, query.query) ? [current] : [];
    }).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }

  list(owner: string, q: string) {
    return this.select({ owner }, { query: q }, true).map((v) => summary(v, owner, this.excluded(owner, v.id)));
  }

  private describe(access: Access, id: string, version?: number, asOf?: number): KnowledgeDetail {
    const manage = !access.run;
    const { latest, entry, versions } = this.find(access, id, version, manage);
    const visible = versions.filter((v) => (asOf === undefined || v.version <= asOf) && this.permitted(access, v, manage));
    // Revision reasons can themselves contain knowledge from another entry.
    if (access.run) for (const revision of visible) this.use(access.run, revision, "seen");
    return { ...summary(entry, access.owner, false), currentVersion: latest.version, body: entry.body,
      appliesTo: entry.appliesTo, versions: visible.map(versionOf),
      sources: publicSources(entry.sources) };
  }

  // The editor posts the current text along with a correction. Charge the
  // ordinary HTTP request allowance to the edit, not the document it replaces.
  editorBytes(owner: string, id: string) {
    if (this.excluded(owner, id)) return 0;
    const { entry: { title, body, path, appliesTo } } = this.find({ owner }, id, undefined, true);
    return Buffer.byteLength(JSON.stringify({ title, body, path, appliesTo }));
  }

  detail(owner: string, id: string, version?: number) {
    if (this.excluded(owner, id)) unavailable();
    return this.describe({ owner }, id, version);
  }

  async source(access: Access, id: string, version: number, index: number): Promise<string> {
    if (this.excluded(access.owner, id)) unavailable();
    const { entry } = this.find(access, id, version, !access.run);
    const source = entry.sources[number(index, "source") - 1];
    if (!source) invalid("请选择 sources 中存在的来源编号。");
    let text: string | undefined;
    if (source.note) {
      const link = source.note;
      text = link.source === undefined ? this.find(access, link.id, link.version).entry.body
        : await this.source(access, link.id, link.version, link.source);
    } else if (source.kind === "correction") text = source.text;
    else text = await this.origin.open(source, entry.scope, access.owner, access.run);
    if (text === undefined || this.excluded(access.owner, id)) unavailable();
    this.find(access, id, version, !access.run);
    return text;
  }

  citations(run: StoredRun) {
    if (this.blocked(run, true)) return [];
    const rows = this.db.prepare(`SELECT id,version,action FROM knowledge_uses WHERE runId=?
      AND action NOT IN ('seen','inherited') ORDER BY rowid`).all(run.id);
    return rows.flatMap(({ id, version, action }): KnowledgeCitation[] => {
      const row = this.versions({ owner: run.owner }, String(id)).find((v) => v.version === version);
      if (!row || !this.permitted({ owner: run.owner }, row, action === "withdraw" && row.creator === run.owner)) return [];
      return [{ id: row.id, version: row.version, scope: row.scope, title: row.title, action: action as KnowledgeCitation["action"] }];
    });
  }


  /** Pins an authorized version when it leaves a turn's context. */
  pinLearningOrigin(run: StoredRun, id: string, version?: number, source?: number): Origin | undefined {
    try {
      const { entry } = this.find({ owner: run.owner, run }, id, version);
      if (source !== undefined && !entry.sources[source - 1]) return;
      this.use(run, entry, "seen");
      return { kind: "knowledge", label: entry.title + " · 版本 " + entry.version,
        note: { id, version: entry.version, source } };
    } catch (error) {
      if (error instanceof KnowledgeError) return;
      throw error;
    }
  }

  learningOriginAllowed(run: StoredRun, origin: Origin) {
    const access = { owner: run.owner, run };
    const note = origin.note;
    if (!note) return this.origin.available(origin, run.mode ?? "personal", run.owner, run);
    try {
      const { entry } = this.find(access, note.id, note.version);
      return note.source === undefined || !!entry.sources[note.source - 1];
    } catch (error) {
      if (error instanceof KnowledgeError) return false;
      throw error;
    }
  }

  async learningMaterial(run: StoredRun, origin: Origin, ref: string): Promise<ReadSource | undefined> {
    const note = origin.note;
    if (!note) return;
    try {
      const input = { ...note, asOf: note.version };
      const access = { owner: run.owner, run };
      const { entry } = this.find(access, note.id, note.version);
      const { title, body, path, appliesTo, scope, sources } = entry;
      // This capability delegates a fixed version, not the revision-history
      // descriptions or their distinct dependencies.
      const text = note.source === undefined ? JSON.stringify({ id: note.id, version: note.version, currentVersion: note.version,
        scope, title, path, appliesTo, sources: publicSources(sources), versions: [versionOf(entry)] }) + "\n\n" + body
        : await this.source(access, note.id, note.version, note.source);
      if (!this.learningOriginAllowed(run, origin)) return;
      return { id: ref, toolCallId: ref, kind: "knowledge_read", text, completeness: "complete",
        data: { knowledge: input, metadata: { id: note.id, version: note.version, scope: entry.scope } } };
    } catch (error) {
      if (error instanceof KnowledgeError) return;
      throw error;
    }
  }

  tools(run: StoredRun, resolve: SourceResolver, allowed: () => void, questionOrigin?: () => Origin | undefined): KnowledgeTools {
    const access = { owner: run.owner, run };
    const mode = run.mode ?? "personal";
    const perform = async (operation: () => Promise<KnowledgeReceipt> | KnowledgeReceipt) => {
      try {
        allowed();
        const result = await operation();
        allowed();
        return result;
      } catch (error) { return toolError(error); }
    };
    return {
      mode,
      search: (args) => perform(() => {
        const entries = this.select(access, args);
        const hits = entries.map((entry) => {
          this.use(run, entry, "seen");
          return { id: entry.id, version: entry.version };
        });
        const value = { ok: true, hitCount: entries.length };
        return reply("knowledge_search", this.listText(entries), value, { hits, metadata: value });
      }),
      read: (args) => perform(async () => {
        const { latest, entry } = this.find(access, args.id, args.version);
        this.use(run, entry, "seen");
        const input = { id: entry.id, version: entry.version, asOf: latest.version,
          ...(args.source !== undefined ? { source: args.source } : {}) };
        const text = await this.readText(access, input);
        allowed();
        this.use(run, entry, "read");
        return reply("knowledge_read", text, { ok: true }, { knowledge: input,
          metadata: { id: entry.id, version: entry.version, scope: entry.scope, sourceCount: entry.sources.length } });
      }),
      write: (args, callId) => perform(async () => {
        if (args.scope && args.scope !== mode) invalid(mode === "personal"
          ? "私聊只能维护 personal 知识。企业定义请在独立的企业知识会话中提交公开依据。"
          : "企业知识会话只能维护 enterprise 知识。");
        const previous = this.db.prepare("SELECT note FROM knowledge_drafts WHERE runId=? AND callId=?").get(run.id, callId);
        if (previous) return this.staged(JSON.parse(String(previous.note)));
        let current: Revision | undefined;
        if (args.action !== "create") {
          const id = required(args.id, "id");
          const base = number(args.baseVersion, "baseVersion");
          if (this.excluded(access.owner, id)) unavailable();
          current = this.find(access, id, undefined, args.action === "rollback").latest;
          if (current.scope !== mode) unavailable();
          if (current.action !== "withdraw") this.use(run, current, "seen");
          if (current.version !== base) return this.difference(access, current, base);
        } else if (args.id !== undefined || args.baseVersion !== undefined) {
          invalid("创建时由服务分配 id 和版本。修订已有条目请使用 revise。");
        }
        let entry: Revision;
        if (args.action === "create" || args.action === "revise") {
          const title = required(args.title ?? current?.title, "title");
          const body = required(args.body, "body");
          if (!args.sources?.length) invalid("sources 需要至少一项依据。可用 question 表示用户原话，或填写资料原件 ref。");
          const sources: Origin[] = [];
          const checkedRefs = new Set<string>();
          for (const [position, ref] of args.sources.entries()) {
            if (checkedRefs.has(ref)) continue;
            checkedRefs.add(ref);
            if (ref === "question") {
              const question = questionOrigin?.() ?? (!run.background ? {
                kind: "question" as const, label: mode === "enterprise" ? "企业知识会话 · 用户原话" : "用户原话", run: run.id,
              } : undefined);
              if (!question) invalid("学习安排未获得本轮用户原话，请选择可读资料作为依据。");
              sources.push(question);
              continue;
            }
            const source = await resolve(ref, `sources[${position}]`);
            if (source && !source.note) {
              sources.push(source);
              continue;
            }
            // A self-reference carries forward the chosen original sources.
            // A cross-note reference pins both the note and any chosen source.
            const link = source?.note;
            const { entry: linked } = this.find(access, link?.id ?? ref, link?.version);
            const index = link?.source;
            const selected = index === undefined ? undefined : linked.sources[number(index, "source") - 1];
            if (index !== undefined && !selected) unavailable();
            this.use(run, linked, "read");
            if (linked.id === current?.id) {
              sources.push(...(selected ? [selected] : linked.sources));
            } else {
              const label = selected ? linked.title + " · " + selected.label : linked.title;
              sources.push({ kind: "knowledge", label, note: { id: linked.id, version: linked.version, source: index } });
            }
          }
          allowed();
          entry = { id: current?.id ?? randomUUID(), creator: current?.creator ?? run.owner, scope: mode, title,
            path: args.path ?? current?.path ?? "", body, appliesTo: args.appliesTo ?? current?.appliesTo ?? "",
            action: args.action, reason: args.reason, sources, updatedAt: this.now(), version: (current?.version ?? 0) + 1,
            depends: current?.depends ?? [] };
          if (sources.some((s) => s.note?.id === entry.id)) invalid("修订不能把自身作为依据。");
        } else {
          if (!current) invalid("需要可修改的知识版本。");
          entry = this.revert(access, current, args);
        }
        // The Agent may have used any exposed content in a new field, even
        // in the explanation accompanying a rollback or a withdrawal.
        entry.depends = [...new Set([...entry.depends, ...this.dependencies(run)])].filter((id) => id !== entry.id);
        const restoring = current?.action === "withdraw" && entry.action === "rollback";
        if (!this.permitted(access, entry, restoring)) unavailable();
        const latest = this.versions(access, entry.id)[0];
        if (latest && entry.version !== latest.version + 1) {
          const visible = this.find(access, entry.id).latest;
          return this.difference(access, visible, entry.version - 1);
        }
        if (!latest && entry.version !== 1) unavailable();
        this.db.prepare("INSERT INTO knowledge_drafts(runId,callId,id,version,note) VALUES(?,?,?,?,?)")
          .run(run.id, callId, entry.id, entry.version, JSON.stringify(entry));
        if (!restoring) this.use(run, entry, entry.action);
        return this.staged(entry);
      }),
    };
  }

  private dependencies(run: StoredRun) {
    return this.db.prepare("SELECT DISTINCT id FROM knowledge_uses WHERE runId=?").all(run.id).map((row) => String(row.id));
  }

  private staged(entry: Revision): KnowledgeReceipt {
    return { value: { ok: true }, text: JSON.stringify({ ok: true, id: entry.id, version: entry.version,
      action: entry.action, scope: entry.scope, publication: "随本轮回答成功发布，停止或失败会取消本轮更改。" }) };
  }

  private difference(access: Access, current: Revision, base: number) {
    const old = this.find(access, current.id, base).entry;
    if (access.run) {
      // Resolving a source may have yielded to another writer. The newest
      // version in this diff can have dependencies not present at admission.
      this.use(access.run, old, "seen");
      this.use(access.run, current, "seen");
    }
    const fields: Array<{ field: string; before: unknown; current: unknown }> = [];
    for (const field of ["title", "body", "path", "appliesTo", "reason", "action", "restoredFrom"] as const) {
      if (old[field] !== current[field]) fields.push({ field, before: old[field] ?? null, current: current[field] ?? null });
    }
    if (JSON.stringify(old.sources) !== JSON.stringify(current.sources)) {
      fields.push({ field: "sources", before: publicSources(old.sources), current: publicSources(current.sources) });
    }
    const value = { ok: false, code: "knowledge_conflict" };
    return reply("knowledge_conflict", JSON.stringify({ ...value, id: current.id, baseVersion: base,
      currentVersion: current.version, differences: fields, message: "该版本已被修改。本次未写入。" }), value);
  }

  private listText(entries: Revision[]) {
    return entries.map(({ id, version, title, scope, path, appliesTo }) =>
      JSON.stringify({ id, version, title, scope, path, appliesTo })).join("\n");
  }

  private async readText(access: Access, input: NoteRead & { asOf: number }) {
    const { id, version, source, asOf } = input;
    if (source !== undefined) return this.source(access, id, number(version, "version"), source);
    const { body, sources, versions, scope, title, path, appliesTo } = this.describe(access, id, version, asOf);
    return JSON.stringify({ id, version, currentVersion: asOf, scope, title, path, appliesTo, sources, versions }) + "\n\n" + body;
  }

  // Search and note receipts contain stable references, not a second copy of
  // a mutable note. Reconstruct exactly the selected versions and source order.
  async hydrate(run: StoredRun, source: ReadSource) {
    const access = { owner: run.owner, run };
    const data = source.data as { knowledge?: NoteRead & { asOf: number }; hits?: { id: string; version: number }[] } | undefined;
    try {
      if (source.kind === "knowledge_search" && data?.hits) {
        source.text = this.listText(data.hits.map(({ id, version }) => this.find(access, id, version).entry));
      } else if (source.kind === "knowledge_read" && data?.knowledge) {
        source.text = await this.readText(access, data.knowledge);
      }
      return source;
    } catch (error) {
      if (error instanceof KnowledgeError) return undefined;
      throw error;
    }
  }

  private revert(access: Access, current: Revision, change: { action: string; version?: number; reason?: string }) {
    if (change.action === "withdraw" && current.creator !== access.owner) unavailable();
    if (change.action !== "withdraw" && change.action !== "rollback") invalid("不支持的知识操作。");
    const rollback = change.action === "rollback";
    const selected = rollback
      ? this.find(access, current.id, number(change.version, "version"), true).entry : current;
    if (selected.action === "withdraw") invalid("请选择撤回之前的有效版本。");
    return { ...selected, action: rollback ? "rollback" as const : "withdraw" as const, version: current.version + 1,
      restoredFrom: rollback ? selected.version : undefined, updatedAt: this.now(), reason: change.reason };
  }

  private insert(entry: Revision) {
    this.db.prepare("INSERT INTO knowledge_versions(scope,id,version,note) VALUES(?,?,?,?)")
      .run(this.scope, entry.id, entry.version, JSON.stringify(entry));
    if (entry.action === "withdraw") {
      this.db.prepare("INSERT OR IGNORE INTO knowledge_denials(scope,owner,id) VALUES(?,'',?)").run(this.scope, entry.id);
    } else if (entry.action === "rollback") {
      this.db.prepare("DELETE FROM knowledge_denials WHERE scope=? AND owner='' AND id=?").run(this.scope, entry.id);
    }
  }

  // Called inside the same transaction that makes the Pi answer visible.
  publish(run: StoredRun) {
    if (this.blocked(run)) unavailable();
    const access = { owner: run.owner };
    const pending = this.db.prepare("SELECT note FROM knowledge_drafts WHERE runId=? ORDER BY rowid").all(run.id);
    const changed: Array<{ id: string; version: number; scope: KnowledgeScope; withdrawn: boolean }> = [];
    for (const { note } of pending) {
      const entry: Revision = JSON.parse(String(note));
      const latest = this.versions(access, entry.id)[0];
      if ((latest?.version ?? 0) !== entry.version - 1) {
        throw new KnowledgeError("knowledge_conflict", "知识版本发生变化，未发布本轮修订。");
      }
      const restoring = latest?.action === "withdraw" && entry.action === "rollback" && latest.creator === run.owner;
      if (this.excluded(run.owner, entry.id) || (latest && !this.permitted(access, latest, restoring)) ||
        !this.permitted(access, entry, restoring)) unavailable();
      this.insert(entry);
      if (restoring) this.use(run, entry, "rollback");
      changed.push({ id: entry.id, version: entry.version, scope: entry.scope, withdrawn: entry.action === "withdraw" });
    }
    this.discard(run);
    return changed;
  }

  discard(run: StoredRun) {
    this.db.prepare("DELETE FROM knowledge_drafts WHERE runId=?").run(run.id);
  }

  change(owner: string, id: string, change: KnowledgeChange) {
    const { latest } = this.find({ owner }, id, undefined, true);
    if (number(change.baseVersion, "baseVersion") !== latest.version) {
      throw new KnowledgeError("knowledge_conflict", "知识版本发生变化，请先核对最新版本。");
    }
    if (change.action === "include") {
      this.db.prepare("DELETE FROM knowledge_denials WHERE scope=? AND owner=? AND id=?").run(this.scope, owner, id);
      return;
    }
    if (change.action === "exclude" || change.action === "delete") {
      const remove = change.action === "delete";
      if (remove && latest.creator !== owner) unavailable();
      this.db.prepare("INSERT OR IGNORE INTO knowledge_denials(scope,owner,id) VALUES(?,?,?)")
        .run(this.scope, remove ? "" : owner, id);
      if (remove) this.db.prepare("DELETE FROM knowledge_versions WHERE scope=? AND id=?").run(this.scope, id);
      return;
    }
    if (this.excluded(owner, id)) unavailable();
    if (change.action === "correct") {
      if (latest.action === "withdraw") unavailable();
      const reason = required(change.reason, "reason");
      const body = required(change.body, "body");
      for (const field of ["title", "appliesTo", "path"] as const) {
        if (change[field] !== undefined && typeof change[field] !== "string") invalid("请提供文本。");
      }
      const source: Origin = { kind: "correction", label: "工作区纠正说明", text: reason };
      this.insert({ ...latest, title: required(change.title ?? latest.title, "title"), path: change.path ?? latest.path,
        appliesTo: change.appliesTo ?? latest.appliesTo, version: latest.version + 1, updatedAt: this.now(),
        action: "revise", reason, body, sources: [...latest.sources, source], restoredFrom: undefined });
    } else {
      this.insert(this.revert({ owner }, latest, { action: change.action,
        version: change.action === "rollback" ? change.version : undefined }));
    }
    return { id, version: latest.version + 1, scope: latest.scope };
  }
}
