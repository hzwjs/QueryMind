import { constants as bufferConstants } from "node:buffer";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";

const execFileAsync = promisify(execFile);

type RepositoryContext = {
  name: string;
  available: boolean;
  rootLabel: string;
  revision?: string;
  error?: string;
};

export type RepositoryCitation = {
  path: string;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  reason: string;
};

export type RepositorySearchArgs = {
  query: string;
  paths?: string[];
  limit?: number;
  offset?: number;
  contextLines?: number;
};

export type RepositoryReadArgs = {
  path: string;
  startLine?: number;
  endLine?: number;
};

export type RepositoryTraceArgs = {
  symbol: string;
  paths?: string[];
  limit?: number;
  offset?: number;
  contextLines?: number;
};

export type RepositorySearchResult = {
  context: RepositoryContext;
  query: string;
  matches: RepositoryCitation[];
  pathHints?: string[];
  truncated: boolean;
  completeness?: "complete" | "partial";
  matchCount?: number;
  offset?: number;
  nextOffset?: number;
  skippedFiles?: number;
  unscannedDirectories?: number;
  resourceLimit?: { code: "selection_too_large" };
  message?: string;
};

type RepositoryReadResult = {
  context: RepositoryContext;
  citation?: RepositoryCitation;
  message?: string;
};

type RepositoryTraceResult = RepositorySearchResult & {
  symbol: string;
};

type RepositoryFile = { path: string; absolute: string };
type RepositoryListing = { files: string[]; unreadableDirectories: string[] };
type RepositorySelection = { text: string; from: number; to: number };
type LineRange = Pick<RepositoryCitation, "lineStart" | "lineEnd">;
type SearchText = {
  text: string;
  starts: number[];
  hashes: number[];
  jsonLengths: number[];
};
type SearchHit = Omit<RepositoryCitation, "excerpt"> & {
  source: SearchText;
  from: number;
  to: number;
  termCount: number;
  pathRank: number;
  temporary: number;
  matchOrder: number;
  lineLength: number;
  score: number;
};

type SharedRepositoryCache = {
  usedAt: number;
  context?: { expiresAt: number; value: Promise<RepositoryContext> };
  listing?: { expiresAt: number; rootMtimeMs?: number; loading?: boolean; value: Promise<RepositoryListing> };
};

const ignoredDirectories = new Set([
  ".git", ".idea", ".serena", ".codex", ".claude", ".pnpm-store", "node_modules", "target", "build", "dist", "output", "logs", "shots", "arthas-output", "deploy", ".archify", ".worktrees", ".cache", ".local", ".test-runtime", "snapshot", "snapshots", "archive", "archives",
]);
const readableExtensions = new Set([".java", ".kt", ".groovy", ".sql", ".xml", ".md", ".yaml", ".yml", ".json", ".properties", ".txt", ".ts", ".tsx", ".js", ".jsx", ".py", ".sh"]);
const sensitivePathPattern = /(^|[/\\])(?:\.env(?:\..*)?|credentials?|secrets?|private|.*\.(?:pem|key|p12|pfx))$/i;
const sensitiveLinePattern = /(["']?)(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key)\1\s*([:=])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s;]+)/gi;
const sharedCacheTtlMs = 5_000;
const sharedCacheLimit = 32;
const sharedRepositoryCaches = new Map<string, SharedRepositoryCache>();

function sharedRepositoryCache(root: string): SharedRepositoryCache {
  const existing = sharedRepositoryCaches.get(root);
  const usedAt = Date.now();
  if (existing) {
    existing.usedAt = usedAt;
    return existing;
  }
  if (sharedRepositoryCaches.size >= sharedCacheLimit) {
    const oldest = [...sharedRepositoryCaches.entries()].sort((left, right) => left[1].usedAt - right[1].usedAt)[0];
    if (oldest) sharedRepositoryCaches.delete(oldest[0]);
  }
  const created = { usedAt };
  sharedRepositoryCaches.set(root, created);
  return created;
}

export class RepositoryExplorer {
  private readonly root: string | undefined;
  private readonly shared: SharedRepositoryCache | undefined;
  private realRoot: string | undefined;
  private contextCache: Promise<RepositoryContext> | undefined;

  constructor(root = process.env.QUERYMIND_REPO_ROOT) {
    this.root = root?.trim() ? resolve(root) : undefined;
    this.shared = this.root ? sharedRepositoryCache(this.root) : undefined;
  }

  context(): Promise<RepositoryContext> {
    if (!this.shared) return this.contextCache ??= this.inspectContext();
    const now = Date.now();
    if (!this.shared.context || this.shared.context.expiresAt <= now) {
      this.shared.context = { expiresAt: now + sharedCacheTtlMs, value: this.inspectContext() };
    }
    return this.shared.context.value;
  }

  private async inspectContext(): Promise<RepositoryContext> {
    if (!this.root) {
      return {
        name: "repository",
        available: false,
        rootLabel: "repository",
        error: "未配置 QUERYMIND_REPO_ROOT，仓库工具处于不可用状态。",
      };
    }
    const rootLabel = basename(this.root) || "repository";
    try {
      const stat = await fs.stat(this.root);
      if (!stat.isDirectory()) throw new Error("仓库路径不是目录");
      this.realRoot = await fs.realpath(this.root);
      let revision: string | undefined;
      try {
        const result = await execFileAsync("git", ["-C", this.root, "rev-parse", "HEAD"], { timeout: 2_000 });
        revision = result.stdout.trim() || undefined;
      } catch {
        revision = undefined;
      }
      return { name: rootLabel, available: true, rootLabel, revision };
    } catch (error) {
      return {
        name: rootLabel,
        available: false,
        rootLabel,
        error: `无法读取仓库：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async search(args: RepositorySearchArgs, signal?: AbortSignal): Promise<RepositorySearchResult> {
    const context = await this.context();
    const query = args.query.trim();
    if (!context.available || !this.root) return { context, query, matches: [], truncated: false, message: context.error };
    if (!query) return { context, query, matches: [], truncated: false, message: "repo_search 需要关键词。" };
    const allowedPaths = await normalizeRepositoryPathHints(args.paths, this.root);
    const { files, unreadableDirectories } = allowedPaths?.length === 0
      ? { files: [], unreadableDirectories: [] } : await this.listFiles();
    const withinScope = (file: string) => !allowedPaths || allowedPaths.some((hint) => atOrBelow(file, hint));
    const candidates = files.filter(withinScope);
    const unscannedDirectories = unreadableDirectories.filter((path) =>
      withinScope(path) || allowedPaths?.some((hint) => atOrBelow(hint, path))).length;
    const terms = searchTerms(query);
    const rankPath = pathRanker(query, terms);
    const hits: SearchHit[] = [];
    const ordinaryLengths: number[] = [];
    const hints: Array<{ path: string; rank: number; temporary: number }> = [];
    let skippedFiles = 0;
    filesToScan: for await (const { file, text } of this.readCandidates(candidates, signal)) {
      if (text === undefined) {
        skippedFiles++;
        continue;
      }
      const pathRank = rankPath(file);
      const temporary = Number(hasTemporaryDirectory(file));
      const lines = text.split(/\r?\n/).map(redactSensitiveLine);
      let source: SearchText | undefined;
      let matchOrder = 0;
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        const lower = line.toLowerCase();
        const matched = terms.filter((term) => lower.includes(term));
        if (!matched.length) continue;
        const definition = enumContext(lines, index);
        if (!source) {
          source = searchText(lines);
          if (!source) {
            skippedFiles++;
            continue filesToScan;
          }
        }
        const range = args.contextLines === undefined ? definition : nearbyLines(lines.length, index, args.contextLines);
        const lineStart = range?.lineStart ?? index + 1;
        const lineEnd = range?.lineEnd ?? index + 1;
        // A data dictionary row can connect a term and its qualified field
        // even when the containing file has a general name.
        const dictionaryRow = file.endsWith(".md") && matched.length > 1
          && /^\s*\|.*\|.*\|/.test(line) && /\b[a-z_]\w*\.[a-z_]\w*\b/i.test(line);
        const symbol = definition && pathRank === 2 && (matched.length > 1 || matched.some((word) => word.includes(".")));
        const rank = symbol || dictionaryRow ? Math.max(pathRank, 3) : pathRank;
        const lineLength = line.length;
        if (rank < 3) ordinaryLengths.push(lineLength);
        hits.push({
          path: file,
          lineStart,
          lineEnd,
          source,
          from: source.starts[lineStart - 1],
          to: lineEnd === lines.length ? source.text.length : source.starts[lineEnd] - 1,
          reason: `匹配关键词 ${matched.join("、")}`,
          termCount: matched.length,
          pathRank: rank,
          lineLength,
          score: matched.length,
          temporary,
          matchOrder: matchOrder++,
        });
      }
      if (matchOrder === 0 && pathRank > 0) hints.push({ path: file, rank: pathRank, temporary });
    }
    const start = Math.max(0, Math.trunc(args.offset ?? 0));
    const end = args.limit === undefined ? undefined : start + Math.max(0, Math.trunc(args.limit));
    const pathHints = hints.sort((left, right) => right.rank - left.rank || left.temporary - right.temporary || left.path.localeCompare(right.path))
      .slice(start, end).map(({ path }) => path);
    const partial = skippedFiles > 0 || unscannedDirectories > 0;
    const nextOffset = end !== undefined && end > start && end < Math.max(hits.length, hints.length) ? end : undefined;
    const pageCount = Math.max(0, Math.min(end ?? hits.length, hits.length) - start);
    const message = partial ? "仓库扫描有缺口。未读取的文件或目录不参与正文匹配。"
      : hits.length && !pageCount ? "所选范围没有正文命中。"
      : hits.length ? undefined
      : allowedPaths ? "指定路径内没有找到匹配的正文。" : "仓库没有找到匹配的正文。";
    const result: RepositorySearchResult = { context, query, matches: [], pathHints: pathHints.length ? pathHints : undefined,
      truncated: partial, completeness: partial ? "partial" : "complete",
      matchCount: hits.length, offset: start, nextOffset, skippedFiles, unscannedDirectories, message };
    // Ordering moves repeats to the end, but cannot shrink a page that contains all hits.
    const coversAllMatches = start === 0 && pageCount === hits.length;
    if (coversAllMatches && !repositoryPageFits(result, hits)) return repositoryLimitResult(result);

    // A long ordinary line may mention unrelated terms far from each other.
    // Normalize its score against typical hits without changing the excerpt.
    ordinaryLengths.sort((left, right) => left - right);
    const middle = Math.floor(ordinaryLengths.length / 2);
    const upper = ordinaryLengths[middle] ?? 1;
    const lower = ordinaryLengths[Math.floor((ordinaryLengths.length - 1) / 2)] ?? upper;
    const median = Math.max(1, (lower + upper) / 2);
    for (const hit of hits) {
      if (hit.pathRank < 3) hit.score /= Math.sqrt(Math.max(1, hit.lineLength / median));
    }
    hits.sort((left, right) =>
      Number(right.pathRank >= 3) - Number(left.pathRank >= 3)
      || right.score - left.score
      || right.termCount - left.termCount
      || right.pathRank - left.pathRank
      || left.temporary - right.temporary
      || left.matchOrder - right.matchOrder
      || left.path.localeCompare(right.path)
      || left.lineStart - right.lineStart);
    const page = distinctExcerptPage(hits, start, end);
    if (!coversAllMatches && !repositoryPageFits(result, page)) return repositoryLimitResult(result);
    result.matches = page.map(({ path, lineStart, lineEnd, reason, source, from, to }) => ({
      path, lineStart, lineEnd, reason, excerpt: source.text.slice(from, to),
    }));
    return result;
  }

  async read(args: RepositoryReadArgs, signal?: AbortSignal): Promise<RepositoryReadResult> {
    return (await this.readSource(args, signal)).result;
  }

  async readSource(args: RepositoryReadArgs, signal?: AbortSignal): Promise<{ result: RepositoryReadResult; selection?: RepositorySelection }> {
    const context = await this.context();
    if (!context.available || !this.root) return { result: { context, message: context.error } };
    const input = parseRepositoryReadPath(args.path);
    if (!input) return { result: { context, message: "repo_read 引用需要有效的行号范围。" } };
    const path = input.startLine === undefined ? await resolveExternalPath(input.path, this.root) : input.path;
    const file = path ? this.resolveRepositoryFile(path) : undefined;
    if (!file) return { result: { context, message: "repo_read 只允许读取仓库内的相对路径。" } };
    if (isSensitivePath(file.path)) return { result: { context, message: "repo_read 拒绝读取凭据或私钥文件。" } };
    const raw = await this.readTextFile(await this.readablePath(file), signal);
    if (raw === undefined) return { result: { context, message: `无法读取文件 ${file.path}。` } };
    const text = raw.split(/(\r?\n)/).map(redactSensitiveLine).join("");
    const starts = [0];
    for (const match of text.matchAll(/\n/g)) starts.push(match.index! + 1);
    const start = Math.max(1, Math.floor(args.startLine ?? input.startLine ?? 1));
    const requestedEnd = Math.floor(args.endLine ?? input.endLine ?? starts.length);
    if (start > starts.length || requestedEnd < start) return { result: { context, message: `行号超出文件 ${file.path} 的范围。` } };
    const end = Math.min(starts.length, requestedEnd);
    const from = starts[start - 1];
    const next = starts[end];
    const to = next === undefined ? text.length : next - (text[next - 2] === "\r" ? 2 : 1);
    const citation = { path: file.path, lineStart: start, lineEnd: end, excerpt: text.slice(from, to), reason: "按所选行号读取仓库" };
    return { result: { context, citation }, selection: { text, from, to } };
  }

  async trace(args: RepositoryTraceArgs, signal?: AbortSignal): Promise<RepositoryTraceResult> {
    const { symbol, ...search } = args;
    return { ...(await this.search({ ...search, query: symbol }, signal)), symbol };
  }

  private listFiles() {
    if (!this.root || !this.shared) return this.files();
    const shared = this.shared;
    const now = Date.now();
    const cached = shared.listing;
    if (!cached) return this.startListing(now);
    if (cached.loading) return cached.value;
    if (cached.expiresAt > now) {
      return fs.stat(this.root).then(
        (stat) => {
          const current = shared.listing;
          if (!current || current.loading) return current?.value ?? this.startListing(now);
          if (stat.mtimeMs === cached.rootMtimeMs) return cached.value;
          return this.startListing(now);
        },
        () => this.startListing(now),
      );
    }
    return this.startListing(now);
  }

  private startListing(now: number) {
    const value = (async () => {
      const listing = await this.files();
      const rootMtimeMs = await fs.stat(this.root!).then((stat) => stat.mtimeMs, () => undefined);
      this.shared!.listing = { expiresAt: now + sharedCacheTtlMs, rootMtimeMs, value: Promise.resolve(listing) };
      return listing;
    })();
    if (this.shared) this.shared.listing = { expiresAt: now + sharedCacheTtlMs, loading: true, value };
    return value;
  }

  private async files(): Promise<RepositoryListing> {
    const result: string[] = [];
    const unreadableDirectories: string[] = [];
    if (!this.root) return { files: result, unreadableDirectories };
    const visit = async (directory: string): Promise<void> => {
      let entries;
      try { entries = await fs.readdir(directory, { withFileTypes: true }); }
      catch { unreadableDirectories.push(relative(this.root!, directory)); return; }
      for (const entry of entries) {
        if (ignoredDirectories.has(entry.name) || isSensitivePath(entry.name)) continue;
        const absolute = resolve(directory, entry.name);
        if (entry.isDirectory()) { await visit(absolute); continue; }
        if (!entry.isFile() || !readableExtensions.has(extname(entry.name).toLowerCase()) || isSensitivePath(entry.name)) continue;
        const relativePath = relative(this.root!, absolute).split(sep).join("/");
        if (!isSensitivePath(relativePath)) result.push(relativePath);
      }
    };
    await visit(this.root);
    return { files: result.sort(), unreadableDirectories };
  }

  // Bound concurrent file reads and preserve the original candidate order.
  private async *readCandidates(files: string[], signal?: AbortSignal) {
    const batchSize = 8;
    for (let index = 0; index < files.length; index += batchSize) {
      const batch = files.slice(index, index + batchSize);
      const paths = await Promise.all(batch.map((file) => {
        const target = this.resolveRepositoryFile(file);
        return target && this.readablePath(target);
      }));
      signal?.throwIfAborted();
      const texts = await Promise.all(paths.map((path) => this.readTextFile(path, signal)));
      for (const [i, text] of texts.entries()) {
        yield { file: batch[i], text };
      }
    }
  }

  private async readablePath(file: RepositoryFile): Promise<string | undefined> {
    if (isBlockedPath(file.path)) return undefined;
    try {
      const realPath = await fs.realpath(file.absolute);
      const realRoot = await this.repositoryRealRoot();
      if (!realRoot || !isWithinRoot(realPath, realRoot) || isBlockedPath(relative(realRoot, realPath))) return undefined;
      const stat = await fs.stat(realPath);
      if (!stat.isFile()) return undefined;
      return realPath;
    } catch { return undefined; }
  }

  private async readTextFile(realPath: string | undefined, signal?: AbortSignal): Promise<string | undefined> {
    if (!realPath) return undefined;
    try {
      const buffer = await fs.readFile(realPath, { signal });
      if (buffer.includes(0)) return undefined;
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer);
    } catch { signal?.throwIfAborted(); return undefined; }
  }

  private resolveRepositoryFile(path: string): RepositoryFile | undefined {
    if (!this.root || !isRelativeRepositoryPath(path)) return undefined;
    const absolute = resolve(this.root, path);
    if (absolute === this.root || !isWithinRoot(absolute, this.root)) return undefined;
    return { absolute, path: relative(this.root, absolute).split(sep).join("/") };
  }

  private async repositoryRealRoot(): Promise<string | undefined> {
    if (this.realRoot) return this.realRoot;
    if (!this.root) return undefined;
    try {
      this.realRoot = await fs.realpath(this.root);
      return this.realRoot;
    } catch {
      return undefined;
    }
  }
}

function parseRepositoryReadPath(value: string): RepositoryReadArgs | undefined {
  const path = value.trim();
  const normalized = path.replace(/\\/g, "/");
  const referencePattern = /^repository\/(.+)#L([1-9]\d*)-L([1-9]\d*)$/i;
  const citation = referencePattern.exec(path) ?? referencePattern.exec(normalized);
  if (!citation) return { path: normalized };
  const [, citedPath, start, end] = citation;
  const startLine = Number(start);
  const endLine = Number(end);
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || endLine < startLine) return undefined;
  return { path: citedPath, startLine, endLine };
}

async function normalizeRepositoryPathHints(paths: string[] | undefined, root: string): Promise<string[] | undefined> {
  if (paths === undefined) return undefined;
  const allowed = new Set<string>();
  let explicitRoot = false;
  for (const value of paths) {
    const path = await resolveExternalPath(value.trim().replace(/\\/g, "/"), root, basename(root));
    if (!path) continue;
    const parts = path.split("/").filter((part) => part && part !== ".");
    if (parts.length) allowed.add(parts.join("/"));
    else explicitRoot = true;
  }
  return allowed.size || !explicitRoot ? [...allowed] : undefined;
}

async function resolveExternalPath(path: string, root: string, rootName?: string): Promise<string | undefined> {
  if (!isRelativeRepositoryPath(path)) return undefined;
  const slash = path.indexOf("/");
  const prefix = slash < 0 ? path : path.slice(0, slash);
  const suffix = slash < 0 ? "" : path.slice(slash + 1);
  const rootAlias = prefix.toLowerCase() === rootName?.toLowerCase();
  const virtualPrefix = prefix === "repository" && suffix.split("/").some((segment) => segment && segment !== ".");
  if (!rootAlias && !virtualPrefix) return path;
  if (suffix && !isRelativeRepositoryPath(suffix)) return undefined;
  const missing = await fs.lstat(resolve(root, prefix)).then(() => false, (error: NodeJS.ErrnoException) => error.code === "ENOENT");
  return missing ? suffix || "." : path;
}

function isRelativeRepositoryPath(path: string): boolean {
  if (!path || isAbsolute(path) || path.startsWith("\\")) return false;
  const parts = path.split(/[\\/]/);
  const first = parts.find((part) => part && part !== ".");
  return !parts.includes("..") && !/^[a-z]:/i.test(first ?? "");
}

function nearbyLines(lineCount: number, index: number, count: number): LineRange {
  const radius = Math.max(0, Math.trunc(count));
  const from = Math.max(0, index - radius);
  const to = Math.min(lineCount, index + radius + 1);
  return { lineStart: from + 1, lineEnd: to };
}

// Include the enum constants when an enum declaration or its comment matches.
function enumContext(lines: string[], index: number): LineRange | undefined {
  const declaration = /\benum\s+(?:class\s+)?[\w$]+[^;{}]*\{/;
  const start = declaration.test(lines[index]) ? index : index + 1;
  if (!declaration.test(lines[start] ?? "")) return;
  const from = Math.max(0, start - 1);
  let end = start;
  while (end + 1 < lines.length && !/[};]/.test(lines[end])) end++;
  return { lineStart: from + 1, lineEnd: end + 1 };
}

function searchTerms(query: string): string[] {
  const terms = new Set<string>();
  for (const term of query.toLowerCase().match(/[a-z0-9_.$-]+/g) ?? []) terms.add(term);
  for (const chunk of query.toLowerCase().match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    terms.add(chunk);
    for (let index = 0; index < chunk.length - 1; index += 1) terms.add(chunk.slice(index, index + 2));
  }
  if (!terms.size && query.trim()) terms.add(query.trim().toLowerCase());
  return [...terms].filter((term) => term.length >= 2);
}

function pathRanker(query: string, terms: string[]): (file: string) => number {
  const words = new Set(terms);
  const nameKeys = new Set([...terms, query].map(pathNameKey).filter((term) => term.length >= 2));
  const nameFragments = terms.map(pathNameKey).filter((term) => term.length >= 2);
  const compoundNames = terms.filter((term) => term.includes(".") && !readableExtensions.has(extname(term)))
    .map((term) => term.split(".").slice(-2).map(pathNameKey))
    .filter((parts) => parts.every((part) => part.length >= 2));
  return (file) => {
    const slash = file.lastIndexOf("/");
    const name = file.slice(slash + 1).toLowerCase();
    const stem = name.slice(0, name.length - extname(name).length);
    const stemKey = pathNameKey(stem);
    if (words.has(name)) return 4;
    if (nameKeys.has(stemKey) || nameKeys.has(pathNameKey(name))) return 3;
    if (compoundNames.some((parts) => parts.every((part) => stemKey.includes(part)))) return 2;
    if (nameFragments.some((term) => stemKey.includes(term))) return 2;
    const directory = file.slice(0, Math.max(0, slash)).toLowerCase();
    return terms.some((term) => directory.includes(term)) ? 1 : 0;
  };
}

function pathNameKey(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function hasTemporaryDirectory(path: string): boolean {
  return path.split("/").slice(0, -1).some((part) => /^\.?(?:tmp|temp|temporary)(?:[-_.]|$)/i.test(part));
}

const hashBase = 31;
const newline = 10;
const maxStringLength = bufferConstants.MAX_STRING_LENGTH;

function searchText(lines: string[]): SearchText | undefined {
  const starts: number[] = [];
  const hashes: number[] = [];
  const jsonLengths: number[] = [];
  let start = 0, hash = 0, jsonLength = 0;
  for (const line of lines) {
    starts.push(start);
    start += line.length + 1;
    if (start - 1 > maxStringLength) return;
    for (let index = 0; index < line.length; index++) hash = Math.imul(hash, hashBase) + line.charCodeAt(index) | 0;
    hashes.push(hash);
    hash = Math.imul(hash, hashBase) + newline | 0;
    jsonLength += jsonTextLength(line);
    jsonLengths.push(jsonLength);
    jsonLength += 2; // JSON encodes each normalized line separator as \n.
  }
  return { text: lines.join("\n"), starts, hashes, jsonLengths };
}

// Escaped JSON string content, excluding the two enclosing quotes.
function jsonTextLength(text: string): number {
  let length = text.length;
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit === 34 || unit === 92 || unit === 8 || unit === 9 || unit === 10 || unit === 12 || unit === 13) length++;
    else if (unit < 32) length += 5;
    else if (unit >= 0xd800 && unit <= 0xdfff) {
      const next = text.charCodeAt(index + 1);
      if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) index++;
      else length += 5;
    }
  }
  return length;
}

function hashPower(length: number) {
  let base = hashBase, value = 1;
  while (length) {
    if (length % 2) value = Math.imul(value, base);
    length = Math.floor(length / 2);
    base = Math.imul(base, base);
  }
  return value;
}

function excerptHash({ source, from, to, lineStart, lineEnd }: SearchHit) {
  const prefix = lineStart > 1 ? Math.imul(source.hashes[lineStart - 2], hashBase) + newline : 0;
  return source.hashes[lineEnd - 1] - Math.imul(prefix, hashPower(to - from)) | 0;
}

function sameExcerpt(left: SearchHit, right: SearchHit): boolean {
  const length = left.to - left.from;
  if (length !== right.to - right.from) return false;
  if (left.source === right.source && left.from === right.from) return true;
  const leftText = left.source.text;
  const rightText = right.source.text;
  for (let index = 0; index < length; index++) {
    if (leftText.charCodeAt(left.from + index) !== rightText.charCodeAt(right.from + index)) return false;
  }
  return true;
}

function distinctExcerptPage(hits: SearchHit[], start: number, end?: number): SearchHit[] {
  const unique: SearchHit[] = [];
  const repeated: SearchHit[] = [];
  // The hash finds candidates. Exact range comparison retains the original
  // ordering even when two different excerpts have the same hash.
  const seen = new Map<number, SearchHit[]>();
  for (const hit of hits) {
    const fingerprint = excerptHash(hit);
    const bucket = seen.get(fingerprint);
    if (bucket?.some((previous) => sameExcerpt(previous, hit))) {
      repeated.push(hit);
      continue;
    }
    if (bucket) bucket.push(hit);
    else seen.set(fingerprint, [hit]);
    unique.push(hit);
  }
  return unique.slice(start, end).concat(
    repeated.slice(Math.max(0, start - unique.length), end === undefined ? undefined : Math.max(0, end - unique.length)),
  );
}

function isSensitivePath(value: string): boolean {
  const normalized = value.replace(/\\/g, "/");
  return sensitivePathPattern.test(normalized) || /(^|[/\\])(?:\.env|.*(?:credential|secret|private).*)$/i.test(normalized);
}

function isBlockedPath(path: string): boolean {
  return isSensitivePath(path) || path.split(/[\\/]/).some((segment) => ignoredDirectories.has(segment));
}

function redactSensitiveLine(line: string): string {
  return line.replace(sensitiveLinePattern, (_match, quote: string, key: string, separator: string) =>
    `${quote}${key}${quote}${separator}[REDACTED]`);
}

function isWithinRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function atOrBelow(file: string, directory: string): boolean {
  return !directory || file === directory || file.startsWith(`${directory}/`);
}

export function repositoryCitationRef(citation: Pick<RepositoryCitation, "path" | "lineStart" | "lineEnd">): string {
  return `repository/${citation.path}#L${citation.lineStart}-L${citation.lineEnd}`;
}

const pathHintPrefix = "候选路径可用 repo_read 核对：";
const noEvidence = "没有找到仓库证据。";
const nextPageHint = (offset: number) => `下一段命中可用 offset=${offset}。`;

function repositoryPageFits(result: RepositorySearchResult, page: SearchHit[]): boolean {
  let length = 0, archiveLength = 2, separator = false;
  function append(units: number, escaped: number, newLine: boolean) {
    length += units + Number(newLine && separator);
    archiveLength += escaped + 2 * Number(newLine && separator);
    separator = true;
    return length <= maxStringLength && archiveLength <= maxStringLength;
  }
  function appendText(text: string, newLine: boolean) {
    return append(text.length, jsonTextLength(text), newLine);
  }
  for (const hit of page) {
    const prefix = repositoryCitationRef(hit) + "：";
    const jsonStart = hit.lineStart === 1 ? 0 : hit.source.jsonLengths[hit.lineStart - 2] + 2;
    const escapedExcerpt = hit.source.jsonLengths[hit.lineEnd - 1] - jsonStart;
    if (!append(prefix.length + hit.to - hit.from, jsonTextLength(prefix) + escapedExcerpt, true)) return false;
  }
  if (!page.length && !appendText(result.message ?? noEvidence, true)) return false;
  if (result.pathHints?.length) {
    if (!appendText(pathHintPrefix, true)) return false;
    for (const [index, path] of result.pathHints.entries()) {
      if ((index > 0 && !appendText("、", false)) || !appendText(path, false)) return false;
    }
  }
  if (page.length && result.message && !appendText(result.message, true)) return false;
  return result.nextOffset === undefined || appendText(nextPageHint(result.nextOffset), true);
}

export function repositoryLimitResult<T extends RepositorySearchResult>(result: T): T {
  const scanGap = result.skippedFiles || result.unscannedDirectories ? "仓库扫描有缺口。未读取的文件或目录不参与正文匹配。" : "";
  const retry = `保持原检索词或符号、路径和上下文行数，选择较小的 limit，从 offset=${result.offset ?? 0} 重新检索。结果可能随仓库变化。`;
  return {
    ...result, matches: [], pathHints: undefined, nextOffset: undefined,
    truncated: true, completeness: "partial", resourceLimit: { code: "selection_too_large" },
    message: `本次所选范围超出可表示或归档的文本大小，未生成可读原件。${scanGap}${retry}`,
  };
}

export function repositorySummary(result: RepositorySearchResult | RepositoryTraceResult): string {
  if (!result.context.available) return result.message ?? "仓库不可用。";
  const lines = result.matches.length
    ? result.matches.map((match) => `${repositoryCitationRef(match)}：${match.excerpt}`)
    : [result.message ?? noEvidence];
  if (result.pathHints?.length) lines.push(pathHintPrefix + result.pathHints.join("、"));
  if (result.matches.length && result.message) lines.push(result.message);
  if (result.nextOffset !== undefined) lines.push(nextPageHint(result.nextOffset));
  return lines.join("\n");
}
