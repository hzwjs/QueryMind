import { constants as bufferConstants } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AgentReadError } from "./agentRead.ts";
import type { StoredRun } from "./conversationStore.ts";
import type { ReadSource } from "./turnArchive.ts";

export const memoryKinds = ["user", "assistant", "schema", "repository", "result", "view"] as const;
export type MemoryQuery = {
  query: string;
  source?: typeof memoryKinds[number];
  session?: string;
  from?: string;
  until?: string;
};

// Only original materials of a published turn can be searched. In particular,
// a search, projection, internal error or superseded rendering is not a source.
export function category(kind: string) {
  switch (kind) {
    case "user": case "assistant": case "result": case "view": return kind;
    case "schema_databases": case "schema_search": case "schema_describe": return "schema";
    case "repo_read": case "repo_search": case "repo_trace": return "repository";
  }
}

function timestamp(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback;
  const time = Date.parse(value);
  if (!Number.isFinite(time) || !/^\d{4}-\d\d-\d\d(?:T.*(?:Z|[+-]\d\d:\d\d))?$/i.test(value)) {
    throw new AgentReadError("from 和 until 使用 ISO 日期或带时区的时间。");
  }
  return time;
}

export function memoryBounds({ from, until, query }: MemoryQuery) {
  const start = timestamp(from, -Infinity), end = timestamp(until, Infinity);
  if (start >= end) throw new AgentReadError("from 须早于 until。");
  if (query.includes("\0")) throw new AgentReadError("query 不能含空字符。");
  return { start, end };
}

export function publication(run: StoredRun) {
  return JSON.stringify([run.tree, run.parentId, run.conversationId, run.submissionId, run.answerId]);
}

// A separator on each side of a code point lets the native trigram tokenizer
// find even one-character terms. Punctuation and digits remain literal.
// The index only selects candidates. Offsets always come from original text.
function indexText(text: string) {
  return " " + text.replaceAll("\0", " ").replace(/./gsu, "$& ");
}

// This is the synchronous budget for an optional FTS representation. The
// regexp replacement builds a fragment per code point as well as its output.
// Missing postings always fall back to scanning the authorized originals.
const indexExpansionBudget = Math.min(1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
const shortLiteralLimit = 8 * 1024;
const nonAsciiCased = /(?=[^\u0000-\u007f])\p{Cased}/u;

function indexTextFits(sources: readonly Pick<ReadSource, "text">[], capacity: number) {
  // One leading space per source, one separator per code point, and a newline
  // between sources. A code point takes at most two UTF-16 units.
  let shortest = sources.length + Math.max(0, sources.length - 1);
  let length = shortest;
  for (const { text } of sources) {
    shortest += text.length + Math.ceil(text.length / 2);
    if (shortest > capacity) return false;
    length += 2 * text.length;
  }
  if (length <= capacity) return true;
  for (const { text } of sources) {
    const pair = /[\ud800-\udbff][\udc00-\udfff]/g;
    while (pair.test(text)) if (--length <= capacity) return true;
  }
  return false;
}

export type Lane = "messages" | "attachments";

export class HistoryIndex {
  constructor(private readonly db: DatabaseSync, private readonly capacity = indexExpansionBudget) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS history_documents(
        documentId INTEGER PRIMARY KEY, runId TEXT NOT NULL REFERENCES runs(id),
        lane TEXT NOT NULL, publication TEXT NOT NULL, UNIQUE(runId, lane)
      ) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS history_terms USING fts5(
        body, content='', contentless_delete=1, tokenize='trigram'
      );
    `);
  }

  // Missing document, missing FTS row, or stale publication: read the original
  // in this search and rebuild the derived posting, never report a false miss.
  candidates(query: string, scope: string, owner: string) {
    // Long terms use the original matcher directly. SQLite's Unicode folding
    // data can also differ from JavaScript's for non-ASCII cased letters.
    if (query.length > shortLiteralLimit || nonAsciiCased.test(query) || !indexTextFits([{ text: query }], this.capacity)) {
      return (_run: StoredRun, _lane: Lane) => "match" as const;
    }
    const term = '"' + indexText(query).replaceAll('"', '""') + '"';
    // Compute the posting list once. With some SQLite versions MATCH together
    // with rowid=? returns a hit from another document, reopening every tree.
    const documents = this.db.prepare(`SELECT d.runId, d.lane, d.publication,
      d.documentId IN (SELECT rowid FROM history_terms WHERE history_terms MATCH ?) AS hit
      FROM history_documents d JOIN history_terms t ON t.rowid=d.documentId
      JOIN runs r ON r.id=d.runId WHERE r.scope=? AND r.owner=? AND r.state='published'`)
      .all(term, scope, owner);
    const indexed = new Map(documents.map((row) => [row.runId + "/" + row.lane, row]));
    return (run: StoredRun, lane: Lane) => {
      const row = indexed.get(run.id + "/" + lane);
      if (row?.publication !== publication(run)) return "missing";
      return !query || row.hit ? "match" : "skip";
    };
  }

  forget(runId: string) {
    this.db.prepare("DELETE FROM history_terms WHERE rowid IN (SELECT documentId FROM history_documents WHERE runId=?)").run(runId);
    this.db.prepare("DELETE FROM history_documents WHERE runId=?").run(runId);
  }

  replace(run: StoredRun, lane: Lane, sources: ReadSource[]) {
    // An unrepresentable posting stays missing so searches use the originals.
    if (!indexTextFits(sources, this.capacity)) return;
    const text = sources.map(({ text }) => indexText(text)).join("\n");
    this.db.exec("SAVEPOINT history_rebuild");
    try {
      const row = this.db.prepare(`INSERT INTO history_documents(runId,lane,publication) VALUES(?,?,?)
        ON CONFLICT(runId,lane) DO UPDATE SET publication=excluded.publication RETURNING documentId`)
        .get(run.id, lane, publication(run))!;
      this.db.prepare("INSERT OR REPLACE INTO history_terms(rowid,body) VALUES(?,?)").run(row.documentId, text);
      this.db.exec("RELEASE history_rebuild");
    } catch (error) {
      this.db.exec("ROLLBACK TO history_rebuild; RELEASE history_rebuild");
      // SQLite measures encoded bytes. SQLITE_TOOBIG can occur even when the
      // text fits in a JavaScript string. Leave the posting missing for it too.
      if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR" &&
        "errcode" in error && error.errcode === 18) return;
      throw error;
    }
  }
}

type Location = { id: string; kind: string; start: number; end: number };
export type TurnMatch = { run: StoredRun; matches: Location[] };

function escapedLiteral(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function literalFinder(query: string): (text: string) => Pick<Location, "start" | "end"> | undefined {
  // Keep the simple regexp for ordinary terms. Very long literals can exceed
  // the regexp compiler's stack well before JavaScript's string limit.
  if (query.length <= shortLiteralLimit) {
    const pattern = new RegExp(escapedLiteral(query), "iu");
    return (text) => {
      const match = pattern.exec(text);
      return match ? { start: match.index, end: match.index + match[0].length } : undefined;
    };
  }

  const points = Array.from(query);
  const prefix = new Uint32Array(points.length);
  const sourceOffsets = new Uint32Array(points.length);
  const unicode = new Map<string, RegExp>();
  const equivalent = (expected: string, actual: string) => {
    if (expected === actual) return true;
    const a = expected.charCodeAt(0), b = actual.charCodeAt(0);
    if (a < 128 && b < 128) {
      const lower = a | 32;
      return lower >= 97 && lower <= 122 && lower === (b | 32);
    }
    // ECMAScript /iu uses Unicode simple folding, which is not equivalent
    // to lowercasing (for example, long s and Greek final sigma).
    let same = unicode.get(expected);
    if (!same) {
      same = new RegExp(escapedLiteral(expected), "iu");
      unicode.set(expected, same);
    }
    return same.test(actual);
  };
  for (let i = 1, length = 0; i < points.length; i++) {
    while (length && !equivalent(points[length], points[i])) length = prefix[length - 1];
    if (equivalent(points[length], points[i])) length++;
    prefix[i] = length;
  }

  // Knuth–Morris–Pratt visits each code point once, even for repeated
  // prefixes. Keep original UTF-16 offsets instead of indexing folded text.
  return (text) => {
    if (text.length < points.length) return;
    let count = 0, offset = 0, matched = 0;
    for (const point of text) {
      sourceOffsets[count % points.length] = offset;
      count++;
      offset += point.length;
      while (matched && !equivalent(points[matched], point)) matched = prefix[matched - 1];
      if (equivalent(points[matched], point)) matched++;
      if (matched === points.length) {
        return { start: sourceOffsets[(count - matched) % points.length], end: offset };
      }
    }
  };
}

export function literalMatches(sources: ReadSource[], input: MemoryQuery) {
  const find = literalFinder(input.query);
  return sources.flatMap(({ id, kind, text }): Location[] => {
    if (input.source && category(kind) !== input.source) return [];
    const hit = find(text);
    return hit ? [{ id, kind, ...hit }] : [];
  });
}

// Surrounding words help distinguish matches. The ref always opens the entire
// original, including text outside this display excerpt.
export function excerpt(text: string, { start, end }: Pick<Location, "start" | "end">) {
  let left = Math.max(0, start - 32), right = Math.min(text.length, end + 32);
  if (left > 0 && /[\udc00-\udfff]/.test(text[left])) left--;
  if (right < text.length && /[\udc00-\udfff]/.test(text[right])) right++;
  return (left ? "…" : "") + text.slice(left, right) + (right < text.length ? "…" : "");
}

type Pointer = {
  id: string;
  publication: string;
  assets: Array<{ id: string; kind: string; objects?: string[] }>;
};
export type SearchSnapshot = {
  turns: Pointer[];
  hits: { turn: number; locations: Location[]; branches: number[] }[];
  metadata: { hitCount: number; complete: boolean };
};

export function pointers(
  runs: StoredRun[], matches: TurnMatch[], complete: boolean,
  assets: (run: StoredRun) => Pointer["assets"],
): SearchSnapshot {
  const rows = new Map(runs.map((row) => [row.id, row]));
  const branches = new Map(matches.map(({ run }) => [run.id, [] as string[]]));
  const retained = new Set<string>();
  for (const leaf of sessionEntries(runs)) {
    const path = ancestors(leaf, rows);
    let found = false;
    for (const run of path) {
      const ends = branches.get(run.id);
      if (ends) { ends.push(leaf.id); found = true; }
    }
    if (found) for (const run of path) retained.add(run.id);
  }
  const turns = runs.filter((run) => retained.has(run.id)).map((run) =>
    ({ id: run.id, publication: publication(run), assets: assets(run) }));
  const indices = new Map(turns.map(({ id }, i) => [id, i]));
  const hits = matches.flatMap(({ run, matches: locations }) => {
    const turn = indices.get(run.id);
    if (turn === undefined) { complete = false; return []; }
    return [{ turn, locations, branches: branches.get(run.id)!.map((id) => indices.get(id)!) }];
  });
  return { turns, hits, metadata: { hitCount: hits.length, complete } };
}

export function sessionEntries(runs: StoredRun[]) {
  const parents = new Set(runs.map(({ parentId }) => parentId));
  return runs.filter((run) => run.entry === "retained" || (run.entry !== "removed" && !parents.has(run.id)));
}

export function ancestors(leaf: StoredRun, rows: ReadonlyMap<string, StoredRun>) {
  const path: StoredRun[] = [];
  for (let row: StoredRun | undefined = leaf; row; row = row.parentId ? rows.get(row.parentId) : undefined) {
    if (row.tree !== leaf.tree || path.length >= rows.size) throw new Error("会话分支位置不一致。");
    path.push(row);
  }
  return path;
}

export function searchDocument(snapshot: SearchSnapshot, rows: StoredRun[], originals: ReadonlyMap<string, ReadSource>,
  id: string = "search-" + randomUUID()): Omit<ReadSource, "toolCallId"> {
  const lines = snapshot.hits.map(({ turn, locations, branches }) => {
    const row = rows[turn];
    const sources = references(id, turn, snapshot.turns[turn]);
    const matches = locations.map(({ id: originalId, kind, start, end }) => {
      const original = originals.get(originalId);
      const source = sources.find((item) => item.id === originalId && item.kind === kind);
      if (!source || !original || original.kind !== kind || end > original.text.length) throw new Error("历史原件不可用。");
      return { kind, ref: source.ref, start, end, ...(end > start ? { excerpt: excerpt(original.text, { start, end }) } : {}) };
    });
    return JSON.stringify({
      session: row.tree, time: new Date(row.startedAt).toISOString(),
      matches, branchRefs: branches.map((index) => id + "/" + index + "/branch"),
      related: sources.filter((s) => !locations.some((hit) => hit.id === s.id))
        .map(({ id: _id, ...location }) => location),
    });
  });
  // Catalog labels are derived from the authorized originals on every read.
  // Keep only stable positions in the persisted receipt.
  const turns = snapshot.turns.map((turn) => ({
    ...turn, assets: turn.assets.map(({ id, kind }) => ({ id, kind })),
  }));
  return { id, kind: "memory_search", text: lines.join("\n"),
    completeness: snapshot.metadata.complete ? "complete" : "partial", data: { ...snapshot, turns } };
}

export function references(id: string, index: number, turn: Pointer) {
  const prefix = id + "/" + index + "/";
  return [
    { id: turn.id + "/user", kind: "user", ref: prefix + "user" },
    { id: turn.id + "/assistant", kind: "assistant", ref: prefix + "assistant" },
    ...turn.assets.map((asset, i) => ({ ...asset, ref: prefix + i })),
  ];
}
