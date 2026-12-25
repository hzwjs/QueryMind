import assert from "node:assert/strict";
import { constants as bufferConstants } from "node:buffer";
import test, { type TestContext } from "node:test";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { RepositoryExplorer, repositoryCitationRef, repositoryLimitResult, repositorySummary } from "../server/repositoryExplorer.ts";

async function temporaryDirectory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "querymind-repo-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("benchmark shared repository listing across explorers and directory invalidation", async (t) => {
  const root = await temporaryDirectory(t);
  for (let i = 0; i < 19; i++) await writeFile(join(root, `sample-${i}.ts`), `marker_value = ${i}`);
  const explorer = new RepositoryExplorer(root);
  const sibling = new RepositoryExplorer(root);
  const listed = t.mock.method(fs, "readdir");
  const read = fs.readFile;
  let active = 0, peak = 0;
  t.mock.method(fs, "readFile", async (...args: Parameters<typeof read>) => {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, 4));
      return await read(...args);
    } finally { active--; }
  });
  const [first, second] = await Promise.all([explorer.search({ query: "marker_value" }), sibling.trace({ symbol: "marker_value" })]);
  t.diagnostic(`cold shared listing calls ${listed.mock.callCount()}`);
  assert.equal(listed.mock.callCount(), 1);
  assert.ok(peak > 1 && peak <= 16);
  assert.deepEqual(first.matches, second.matches);
  await writeFile(join(root, "sample-2.ts"), "changed_marker = 100");
  const updated = await explorer.search({ query: "changed_marker" });
  assert.equal(updated.matches[0].excerpt, "changed_marker = 100");

  await writeFile(join(root, "sample-added.ts"), "added_marker = 101");
  const added = await sibling.search({ query: "added_marker" });
  assert.equal(added.matches[0].path, "sample-added.ts");
  assert.equal(listed.mock.callCount(), 2);
  t.diagnostic(`listing calls after directory change ${listed.mock.callCount()}`);
});

test("search, read and trace return generic repository citations", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "logic.ts"), "const metric_a = source_b;\nfunction source_b() { return metric_a; }\n");
  const explorer = new RepositoryExplorer(root);
  const search = await explorer.search({ query: "metric_a", limit: 4 });
  assert.equal(search.context.available, true);
  assert.ok(search.matches.length >= 1);
  assert.match(repositoryCitationRef(search.matches[0]), /^repository\/logic\.ts#L1-L1$/);
  const read = await explorer.read({ path: "logic.ts", startLine: 1, endLine: 2 });
  assert.match(read.citation?.excerpt ?? "", /source_b/);
  const citedRead = await explorer.read({ path: "repository/logic.ts#L1-L2", startLine: 1, endLine: 2 });
  assert.match(citedRead.citation?.excerpt ?? "", /source_b/);
  const trace = await explorer.trace({ symbol: "source_b" });
  assert.ok(trace.matches.length >= 1);
});

test("a qualified symbol includes a bounded enum definition, with readable and redacted line ranges", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "PackageStagePredicate.java"), "// package.stage filter\n");
  await writeFile(join(root, "PackageTransitStage.java"), [
    "package demo;", "/** package.stage */", "public enum PackageTransitStage {",
    "  ARRIVED(1),", "  // token = MASK_THIS_TEST_MARKER", "  IN_TRANSIT(2);", "  void unrelated() {}", "}",
  ].join("\n"));
  const explorer = new RepositoryExplorer(root);
  const result = await explorer.search({ query: "package.stage filter", limit: 1 });
  const citation = result.matches[0];
  const ref = repositoryCitationRef(citation);
  assert.equal(ref, "repository/PackageTransitStage.java#L2-L6");
  assert.equal((await explorer.read({ path: ref })).citation?.excerpt, citation.excerpt);
  assert.match(repositorySummary(result), /ARRIVED\(1\)[\s\S]*\[REDACTED\][\s\S]*IN_TRANSIT\(2\)/);
  assert.doesNotMatch(repositorySummary(result), /MASK_THIS_TEST_MARKER|unrelated/);
  const exact = await explorer.search({ query: "PackageStagePredicate.java package.stage", limit: 1 });
  assert.equal(exact.matches[0].path, "PackageStagePredicate.java");
});

test("an agent can request a citable definition around a search hit without losing the match", async (t) => {
  const root = await temporaryDirectory(t);
  const lines = ["scope", "region_key:", "  R: regular", "  P: priority", "  T: test", "token = PLACEHOLDER", "unrelated"];
  await writeFile(join(root, "routing.yaml"), lines.join("\n"));
  const explorer = new RepositoryExplorer(root);
  const args = { query: "region_key", limit: 1 };
  const exact = await explorer.search(args);
  assert.equal(repositoryCitationRef(exact.matches[0]), "repository/routing.yaml#L2-L2");
  const expanded = await explorer.search({ ...args, contextLines: 4 });
  const reference = repositoryCitationRef(expanded.matches[0]);
  assert.equal(reference, "repository/routing.yaml#L1-L6");
  assert.match(repositorySummary(expanded), /region_key[\s\S]*T: test[\s\S]*\[REDACTED\]/);
  assert.doesNotMatch(repositorySummary(expanded), /PLACEHOLDER|unrelated/);
  assert.equal((await explorer.read({ path: reference })).citation?.excerpt, expanded.matches[0].excerpt);
  const longLine = "中文长行".repeat(5_000);
  await writeFile(join(root, "routing.yaml"), [longLine, "region_key: updated"].join("\n"));
  const long = await explorer.search({ ...args, contextLines: 4 });
  assert.equal(repositoryCitationRef(long.matches[0]), "repository/routing.yaml#L1-L2");
  assert.ok(long.matches[0].excerpt.startsWith(longLine));
  assert.match(repositorySummary(long), /region_key: updated/);
});

test("a dictionary entry connecting a term and a qualified field is discoverable among name matches", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "ParcelTag.ts"), Array.from({ length: 15 }, (_, i) => `const parcel_tag_${i} = ${i};`).join("\n"));
  await writeFile(join(root, "guide.md"), "| 含义 | 数据来源 |\n| 流转标记 | parcel.parcel_tag |\n");
  const explorer = new RepositoryExplorer(root);
  const result = await explorer.search({ query: "parcel_tag 流转标记", limit: 1 });
  assert.equal(repositoryCitationRef(result.matches[0]), "repository/guide.md#L2-L2");
  assert.match(repositorySummary(result), /流转标记.*parcel\.parcel_tag/);
  const scoped = await explorer.search({ query: "parcel_tag 流转标记", paths: ["ParcelTag.ts"], limit: 1 });
  assert.equal(scoped.matches[0].path, "ParcelTag.ts");
});

test("bare virtual references recover reads and scoped searches with a single prefix", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(join(root, "notes"));
  await writeFile(join(root, "notes/guide#draft.md"), "first line\nsource_marker\nother line\n");
  await writeFile(join(root, "elsewhere.md"), "source_marker\n");
  const explorer = new RepositoryExplorer(root);
  const path = "repository/notes/guide#draft.md";
  const direct = await explorer.read({ path, startLine: 2, endLine: 2 });
  assert.partialDeepStrictEqual(direct.citation, { path: "notes/guide#draft.md", lineStart: 2, lineEnd: 2, excerpt: "source_marker" });
  const complete = await explorer.read({ path: `${path}#L1-L3`, startLine: 2, endLine: 2 });
  assert.deepEqual(complete, direct);
  for (const prefix of ["repository", basename(root)]) {
    const search = await explorer.search({ query: "source_marker", paths: [`${prefix}/notes`] });
    const trace = await explorer.trace({ symbol: "source_marker", paths: [`${prefix}/notes/guide#draft.md`] });
    assert.deepEqual(search.matches.map(({ path }) => path), ["notes/guide#draft.md"]);
    assert.deepEqual(trace.matches, search.matches);
  }
  for (const literal of [`./${path}`, `repository/${path}`, `repository/${path}#L2-L2`]) {
    assert.equal((await explorer.read({ path: literal })).citation, undefined);
  }
  for (const scoped of ["./repository/notes", "repository/repository/notes", `repository/${basename(root)}/notes`, `${basename(root)}/repository/notes`]) {
    assert.deepEqual((await explorer.search({ query: "source_marker", paths: [scoped] })).matches, []);
  }
});

test("any top-level literal entry or lstat failure other than ENOENT forbids alias fallback", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "logic.ts"), "source_marker\n");
  const literal = join(root, "repository");
  const explorer = new RepositoryExplorer(root);
  const path = "repository/logic.ts";
  const assertDoesNotFallback = async () => {
    assert.equal((await explorer.read({ path })).citation, undefined);
    assert.deepEqual((await explorer.search({ query: "source_marker", paths: [path] })).matches, []);
    assert.deepEqual((await explorer.trace({ symbol: "source_marker", paths: [path] })).matches, []);
  };
  await writeFile(literal, "a real file");
  await assertDoesNotFallback();
  await rm(literal);
  await mkdir(literal);
  await assertDoesNotFallback();
  await rm(literal, { recursive: true });
  await symlink(join(root, "missing"), literal);
  await assertDoesNotFallback();
  await rm(literal);
  t.mock.method(fs, "lstat", async () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); });
  await assertDoesNotFallback();
});

test("virtual prefixes cannot widen scope or bypass path and file restrictions", async (t) => {
  const root = await temporaryDirectory(t);
  const outside = await temporaryDirectory(t);
  await mkdir(join(root, "C:"));
  for (const path of ["note.ts", "C:note.ts", "C:/note.ts", "secret.ts"]) {
    await writeFile(join(root, path), "source_marker\n");
  }
  const large = "x".repeat(1_024 * 1_024) + "\r\nsource_marker";
  await writeFile(join(root, "large.ts"), large);
  await writeFile(join(outside, "note.ts"), "source_marker\n");
  await symlink(join(outside, "note.ts"), join(root, "linked.ts"));
  const explorer = new RepositoryExplorer(root);
  for (const path of [
    "repository", "repository/", "repository/.", "repository/../note.ts", "repository//note.ts",
    "repository/C:note.ts", "repository/C:/note.ts", "repository/./C:/note.ts",
    "repository\\\\host\\note.ts", "repository/linked.ts", "repository/secret.ts",
  ]) {
    assert.equal((await explorer.read({ path })).citation, undefined, path);
    assert.deepEqual((await explorer.search({ query: "source_marker", paths: [path] })).matches, [], path);
  }
  const largeRead = await explorer.read({ path: "repository/large.ts" });
  assert.equal(largeRead.citation?.excerpt === large, true);
  const largeSearch = await explorer.search({ query: "source_marker", paths: ["repository/large.ts"] });
  assert.match(largeSearch.matches[0].excerpt, /source_marker/);
  for (const path of ["repository//note.ts#L1-L1", "repository/../note.ts#L1-L1", "repository/C:/note.ts#L1-L1"]) {
    assert.equal((await explorer.read({ path })).citation, undefined, path);
  }
});

test("search scope and citation replay preserve a real repository directory", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(join(root, "repository"));
  await writeFile(join(root, "logic.ts"), "const root_only = 1;\nconst shared_marker = 'root';\n");
  await writeFile(join(root, "repository/logic.ts"), "const child_only = 2;\nconst shared_marker = 'child';\n");
  const explorer = new RepositoryExplorer(root);
  const { matches } = await explorer.search({ query: "shared_marker", paths: ["repository"] });
  assert.deepEqual(matches.map(({ path, lineStart }) => [path, lineStart]), [["repository/logic.ts", 2]]);
  assert.match(matches[0].excerpt, /'child'/);
  assert.doesNotMatch(matches[0].excerpt, /'root'/);
  assert.deepEqual((await explorer.search({ query: "root_only", paths: ["repository"] })).matches, []);
  assert.deepEqual((await explorer.trace({ symbol: "child_only", paths: ["logic.ts"] })).matches, []);

  const direct = await explorer.read({ path: "repository/logic.ts" });
  assert.equal(direct.citation?.path, "repository/logic.ts");
  assert.match(direct.citation?.excerpt ?? "", /child_only/);
  const reference = repositoryCitationRef(matches[0]);
  assert.equal(reference, "repository/repository/logic.ts#L2-L2");
  const replay = await explorer.read({ path: reference });
  assert.partialDeepStrictEqual(replay.citation, {
    path: "repository/logic.ts", lineStart: 2, lineEnd: 2, excerpt: "const shared_marker = 'child';",
  });
  const rootReplay = await explorer.read({ path: "repository/logic.ts#L2-L2" });
  assert.equal(rootReplay.citation?.excerpt, "const shared_marker = 'root';");
  assert.equal((await explorer.read({ path: "repository/repository/logic.ts#L20-L20" })).citation, undefined);
});

test("literal hashes survive search, direct reads and quoted line references", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(join(root, "repository"));
  await writeFile(join(root, "logic"), "const wrong_hash_target = 1;\n");
  await writeFile(join(root, "repository/logic#notes.ts"), "const header = 1;\nconst literal_hash = 2;\n");
  await writeFile(join(root, "repository/logic.ts#L2-L2"), "const literal_suffix = 3;\n");
  const explorer = new RepositoryExplorer(root);
  const { matches } = await explorer.search({ query: "literal_hash", paths: ["repository/logic#notes.ts"] });
  assert.deepEqual(matches.map(({ path }) => path), ["repository/logic#notes.ts"]);
  assert.deepEqual((await explorer.search({ query: "wrong_hash_target", paths: ["repository/logic#notes.ts"] })).matches, []);
  assert.match((await explorer.read({ path: matches[0].path })).citation?.excerpt ?? "", /literal_hash/);
  const replay = await explorer.read({ path: repositoryCitationRef(matches[0]) });
  assert.equal(replay.citation?.excerpt, "const literal_hash = 2;");
  const literalReference = await explorer.read({ path: "./repository/logic.ts#L2-L2" });
  assert.equal(literalReference.citation?.path, "repository/logic.ts#L2-L2");
  assert.match(literalReference.citation?.excerpt ?? "", /literal_suffix/);
});

test("a real relative directory takes priority over the repository's root name alias", async (t) => {
  const base = await temporaryDirectory(t);
  const root = join(base, "repository");
  await mkdir(join(root, "repository"), { recursive: true });
  await writeFile(join(root, "root.ts"), "const common_marker = 'root_only';\n");
  await writeFile(join(root, "repository", "child.ts"), "const common_marker = 'child_only';\n");
  const explorer = new RepositoryExplorer(root);
  const scoped = await explorer.search({ query: "common_marker", paths: ["repository"] });
  assert.deepEqual(scoped.matches.map(({ path }) => path), ["repository/child.ts"]);
  const missing = await explorer.search({ query: "root_only", paths: ["repository/root.ts"] });
  assert.deepEqual(missing.matches, []);
  const explicitRoot = await explorer.search({ query: "common_marker", paths: ["."] });
  const implicitRoot = await explorer.search({ query: "common_marker" });
  assert.equal(explicitRoot.matches.length, 2);
  assert.deepEqual(implicitRoot.matches, explicitRoot.matches);
});

test("read rejects files reached through a symlink outside the repository", async (t) => {
  const root = await temporaryDirectory(t);
  const outside = await temporaryDirectory(t);
  await writeFile(join(outside, "outside.ts"), 'const outside = "fixture";\n');
  await symlink(join(outside, "outside.ts"), join(root, "link.ts"));

  const result = await new RepositoryExplorer(root).read({ path: "link.ts" });

  assert.equal(result.citation, undefined);
  assert.match(result.message ?? "", /无法读取文件/);
  const reference = await new RepositoryExplorer(root).read({ path: "repository/link.ts#L1-L1" });
  assert.equal(reference.citation, undefined);
});

test("redacts quoted and comma-containing sensitive values", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "config.ts"), 'const a = password:abc,def;\nconst b = "token":"abc,def";\n');

  const result = await new RepositoryExplorer(root).read({ path: "config.ts" });
  const excerpt = result.citation?.excerpt ?? "";

  assert.equal(excerpt.includes("abc"), false);
  assert.equal(excerpt.includes("def"), false);
  assert.equal((excerpt.match(/\[REDACTED\]/g) ?? []).length, 2);
});

test("redacts escaped characters inside quoted sensitive values", async (t) => {
  const root = await temporaryDirectory(t);
  await writeFile(join(root, "config.ts"), '{"token":"abc\\\"def","other":"visible"}\n');

  const result = await new RepositoryExplorer(root).read({ path: "config.ts" });
  const excerpt = result.citation?.excerpt ?? "";

  assert.doesNotMatch(excerpt, /abc|def/);
  assert.match(excerpt, /\[REDACTED\]/);
  assert.match(excerpt, /"other":"visible"/);
});

test("name-only hints are limited to readable files within the specified paths", async (t) => {
  const root = await temporaryDirectory(t);
  for (const directory of ["scope", "scope-copy", "scope/node_modules", "private"]) {
    await mkdir(join(root, directory), { recursive: true });
  }
  await writeFile(join(root, "scope/Case-Catalog.ts"), "export const description = 'demo';\n");
  await writeFile(join(root, "scope-copy/Case-Catalog.ts"), "export const CaseCatalog = 2;\n");
  await writeFile(join(root, "scope/node_modules/Case-Catalog.ts"), "export const CaseCatalog = 3;\n");
  await writeFile(join(root, "scope/Case-Catalog-Binary.ts"), Buffer.from([0, 0, 0]));
  await writeFile(join(root, "scope/Case-Catalog-Large.ts"), Buffer.alloc(1_024 * 1_024 + 1, "x"));
  await writeFile(join(root, "private/catalog.ts"), "export const CaseCatalog = 4;\n");
  await symlink(join(root, "private/catalog.ts"), join(root, "scope/Case-Catalog-Link.ts"));
  for (const suffix of ["guide", "notes", "overview", "spec"]) {
    await writeFile(join(root, `scope/Case-Catalog-${suffix}.ts`), "export const description = 'demo';\n");
  }

  const explorer = new RepositoryExplorer(root);
  const result = await explorer.search({ query: "case_catalog", paths: ["scope/"] });
  assert.deepEqual(result.matches, []);
  assert.deepEqual(result.pathHints, [
    "scope/Case-Catalog.ts", "scope/Case-Catalog-guide.ts", "scope/Case-Catalog-Large.ts", "scope/Case-Catalog-notes.ts",
    "scope/Case-Catalog-overview.ts", "scope/Case-Catalog-spec.ts",
  ]);
  assert.equal(result.truncated, true);
  assert.equal(result.skippedFiles, 1);
  assert.match(repositorySummary(result), /扫描有缺口[\s\S]*repo_read[\s\S]*scope\/Case-Catalog\.ts/);
  assert.doesNotMatch(repositorySummary(result), /#L|\[REDACTED\]|Link|Binary|scope-copy|node_modules/);
  assert.equal((await explorer.read({ path: "scope/Case-Catalog-Link.ts" })).citation, undefined);
});

test("invalid or empty path hints cannot widen search and explicit root remains usable", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(join(root, "allowed"));
  await writeFile(join(root, "outside-scope.ts"), "const stable_marker = 1;\n");
  await writeFile(join(root, "allowed/content.ts"), "const stable_marker = 2;\n");
  const explorer = new RepositoryExplorer(root);
  const reads = t.mock.method(fs, "readFile");
  for (const paths of [[], ["   "], ["../outside"], ["/"], ["../outside", "C:\\outside"]]) {
    const result = await explorer.search({ query: "stable_marker", paths });
    assert.deepEqual(result.matches, []);
    assert.match(result.message!, /指定路径/);
  }
  assert.equal(reads.mock.callCount(), 0);
  const scoped = await explorer.search({ query: "stable_marker", paths: ["  ", "/missing", "allowed/content.ts"] });
  assert.deepEqual(scoped.matches.map(({ path }) => path), ["allowed/content.ts"]);
  for (const paths of [["./"], [`${basename(root)}/`]]) {
    const all = await explorer.search({ query: "stable_marker", paths });
    assert.equal(all.matches.length, 2);
  }
});

test("matching lines remain in the preview and equivalent hits cover different files", async (t) => {
  const root = await temporaryDirectory(t);
  const longer = "x".repeat(5_000);
  await writeFile(join(root, "a.ts"), `${longer}\n${longer} repair_marker;\nrepair_marker\nrepair_marker\n`);
  await writeFile(join(root, "b.ts"), "password: sample-value; repair_marker\n");
  await writeFile(join(root, "c.ts"), "repair_marker\n");
  const result = await new RepositoryExplorer(root).search({ query: "repair_marker", limit: 3 });
  assert.deepEqual(result.matches.map(({ path, lineStart }) => [path, lineStart]), [["c.ts", 1], ["b.ts", 1], ["a.ts", 2]]);
  assert.match(repositorySummary(result).split("\n").slice(0, 2).join("\n"), /repair_marker/);
  assert.match(result.matches[1].excerpt, /password:\[REDACTED\]/);
  assert.equal(result.matches[2].excerpt, longer + " repair_marker;");
  assert.doesNotMatch(repositorySummary(result), /sample-value/);
});

test("current files and distinct excerpts take precedence over temporary copies", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(join(root, "zz-current"));
  const common = "export const RuleCatalog = 'shared';\n";
  await writeFile(join(root, "zz-current/RuleCatalog.ts"), common);
  await writeFile(join(root, "zz-current/alternatives.ts"), "export const RuleCatalog = 'distinct';\n");
  for (let copy = 0; copy < 9; copy++) {
    const directory = join(root, "tmp", `copy-${copy}`);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "RuleCatalog.ts"), common);
  }

  const explorer = new RepositoryExplorer(root);
  const result = await explorer.trace({ symbol: "RuleCatalog", limit: 3 });
  assert.deepEqual(result.matches.map(({ path }) => path), [
    "zz-current/RuleCatalog.ts", "zz-current/alternatives.ts", "tmp/copy-0/RuleCatalog.ts",
  ]);
  assert.equal(result.matches[0].excerpt, result.matches[2].excerpt);
  assert.notEqual(result.matches[0].excerpt, result.matches[1].excerpt);
  assert.equal(result.truncated, false);
  assert.equal(result.nextOffset, 3);

  const paths = await explorer.search({ query: "RuleCatalog.ts", limit: 2 });
  assert.deepEqual(paths.pathHints, ["zz-current/RuleCatalog.ts", "tmp/copy-0/RuleCatalog.ts"]);
  assert.deepEqual(paths.matches, []);

  const scoped = await explorer.search({ query: "RuleCatalog", paths: ["tmp/copy-1"] });
  assert.deepEqual(scoped.matches.map(({ path }) => path), ["tmp/copy-1/RuleCatalog.ts"]);
  const directHint = await explorer.search({ query: "RuleCatalog.ts", paths: ["tmp/copy-1"] });
  assert.deepEqual(directHint.pathHints, ["tmp/copy-1/RuleCatalog.ts"]);
});

test("distinct context precedes repeats even when different excerpts have the same fingerprint", async (t) => {
  const root = await temporaryDirectory(t);
  const first = "before\ncollision_marker Aa\nafter";
  const collision = "before\ncollision_marker BB\nafter";
  await writeFile(join(root, "a.ts"), first);
  await writeFile(join(root, "b.ts"), first.replaceAll("\n", "\r\n"));
  await writeFile(join(root, "c.ts"), collision);
  const explorer = new RepositoryExplorer(root);
  const args = { query: "collision_marker", contextLines: 1 };
  const result = await explorer.search(args);
  const refs = result.matches.map(({ path, lineStart, lineEnd, excerpt }) => [path, lineStart, lineEnd, excerpt]);
  assert.deepEqual(refs, [["a.ts", 1, 3, first], ["c.ts", 1, 3, collision], ["b.ts", 1, 3, first]]);
  assert.deepEqual((await explorer.search({ ...args, limit: 2 })).matches, result.matches.slice(0, 2));
  assert.deepEqual((await explorer.search({ ...args, offset: 2 })).matches, result.matches.slice(2));
});

test("an unrepresentable overlapping result reports a recoverable page gap without discarding hits", async (t) => {
  const root = await temporaryDirectory(t);
  const line = "repo_probe " + "x".repeat(96) + "\n";
  const hitCount = Math.ceil(Math.sqrt(bufferConstants.MAX_STRING_LENGTH / line.length)) + 1;
  const original = line.repeat(hitCount);
  assert.ok(original.length * hitCount > bufferConstants.MAX_STRING_LENGTH);
  await writeFile(join(root, "sample.ts"), original);
  await writeFile(join(root, "unreadable.ts"), Buffer.from([0]));
  const explorer = new RepositoryExplorer(root);
  const args = { query: "repo_probe", contextLines: hitCount };
  const result = await explorer.search(args);
  assert.deepEqual(result.resourceLimit, { code: "selection_too_large" });
  assert.equal(result.matchCount, hitCount);
  assert.equal(result.offset, 0);
  assert.equal(result.skippedFiles, 1);
  assert.equal(result.unscannedDirectories, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.completeness, "partial");
  assert.equal(result.nextOffset, undefined);
  assert.deepEqual(result.matches, []);
  assert.match(repositorySummary(result), /未生成可读原件.*扫描有缺口.*limit.*offset=0.*仓库变化/);
  assert.doesNotMatch(repositorySummary(result), /没有找到|没有正文命中|repository\/sample.ts/);

  const trace = await explorer.trace({ symbol: args.query, contextLines: args.contextLines });
  assert.deepEqual(trace, { ...result, symbol: args.query });
  const first = await explorer.search({ ...args, limit: 2 });
  assert.equal(first.resourceLimit, undefined);
  assert.equal(first.nextOffset, 2);
  assert.deepEqual(first.matches.map(({ excerpt }) => excerpt), [original, original]);
  const last = await explorer.trace({ symbol: args.query, contextLines: hitCount, offset: hitCount - 1 });
  assert.equal(last.matchCount, hitCount);
  assert.equal(last.offset, hitCount - 1);
  assert.equal(last.resourceLimit, undefined);
  assert.equal(last.matches.length, 1);
  assert.equal(last.matches[0].excerpt, original);
  assert.equal(last.matches[0].lineStart, 1);
  assert.equal(last.matches[0].lineEnd, hitCount + 1);
});

test("a page that fits as raw text can exceed the runtime string size after JSON escaping", async (t) => {
  const root = await temporaryDirectory(t);
  const line = "escape_probe " + "\u0001".repeat(70) + "\n";
  const escapedLength = JSON.stringify(line).length - 2;
  const hitCount = Math.ceil(Math.sqrt(bufferConstants.MAX_STRING_LENGTH / escapedLength)) + 2;
  const original = line.repeat(hitCount);
  assert.ok((original.length + 100) * hitCount < bufferConstants.MAX_STRING_LENGTH);
  assert.ok(escapedLength * hitCount * (hitCount - 1) > bufferConstants.MAX_STRING_LENGTH);
  await writeFile(join(root, "escaped.ts"), original);
  const explorer = new RepositoryExplorer(root);
  const args = { symbol: "escape_probe", contextLines: hitCount };
  const overflow = await explorer.trace({ ...args, offset: 1 });
  assert.deepEqual(overflow.resourceLimit, { code: "selection_too_large" });
  assert.equal(overflow.matchCount, hitCount);
  assert.equal(overflow.offset, 1);
  assert.deepEqual(overflow.matches, []);
  assert.match(overflow.message!, /offset=1/);
  const page = await explorer.trace({ ...args, offset: 1, limit: 2 });
  assert.equal(page.nextOffset, 3);
  assert.deepEqual(page.matches.map(({ excerpt }) => excerpt), [original, original]);
  assert.deepEqual(repositoryLimitResult(page), { ...overflow, pathHints: undefined });
});

test("large searches scan all eligible files and honor Agent-selected hit ranges", { timeout: 15_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const scopes = ["a-notes", "m-area", "x-area", "z-area", "zz-catalog"];
  for (const scope of scopes) await mkdir(join(root, scope));
  const padded = (index: number) => String(index).padStart(4, "0");
  const files = [
    ...Array.from({ length: 2_500 }, (_, index) => `a-notes/status-label-${padded(index)}.md`),
    ...scopes.slice(1, 4).flatMap((scope) => Array.from({ length: 200 }, (_, index) => `${scope}/part-${padded(index)}.ts`)),
  ];
  for (let offset = 0; offset < files.length; offset += 100) {
    await Promise.all(files.slice(offset, offset + 100).map((path) => writeFile(join(root, path), "StatusLabel is referenced.\n")));
  }
  await writeFile(join(root, "zz-catalog/status-label.ts"), "export const StatusLabel = 1;\n");
  const explorer = new RepositoryExplorer(root);
  const reads = t.mock.method(fs, "readFile");
  const first = await explorer.trace({ symbol: "StatusLabel", limit: 8 });
  const total = files.length + 1;
  assert.equal(reads.mock.callCount(), total);
  assert.equal(first.matchCount, total);
  assert.equal(first.truncated, false);
  assert.equal(first.nextOffset, 8);
  assert.equal(first.matches[0].path, "zz-catalog/status-label.ts");
  const paths = reads.mock.calls.map(({ arguments: [path] }) => String(path));
  for (const scope of scopes.slice(1, 4)) assert.ok(paths.some((path) => path.includes(`/${scope}/part-019`)), scope);
  assert.deepEqual(await explorer.trace({ symbol: "StatusLabel", limit: 8 }), first);
  assert.deepEqual(reads.mock.calls.slice(total).map(({ arguments: [path] }) => String(path)), paths);
  assert.equal((await explorer.trace({ symbol: "StatusLabel", offset: total - 1 })).matches.length, 1);

  const absent = await explorer.search({ query: "unmatched content" });
  assert.match(repositorySummary(absent), /仓库没有找到匹配的正文/);
  assert.equal(absent.truncated, false);
  const scoped = await explorer.search({ query: "unmatched content", paths: ["a-notes"] });
  assert.equal(scoped.truncated, false);
  assert.match(repositorySummary(scoped), /指定路径内没有找到匹配的正文/);
});

test("ordinary long lines stay available in search pages and exact file reads", async (t) => {
  const root = await temporaryDirectory(t);
  const original = JSON.stringify(["track_marker", "x".repeat(187_531), "流转状态"]);
  const code = ["const answer = formatStatus(track_marker);",
    ...Array.from({ length: 24 }, (_, index) => `const value_${index} = track_marker; // Use this field in the summary ${index}.`)];
  await Promise.all([
    writeFile(join(root, "Catalog.json"), original),
    writeFile(join(root, "source.ts"), code.join("\n")),
    writeFile(join(root, "guide.md"), "| 流转状态 | demo.track_marker |\n"),
  ]);
  const explorer = new RepositoryExplorer(root);
  const single = await explorer.search({ query: "track_marker", limit: 3 });
  assert.equal(single.matchCount, code.length + 2);
  assert.equal(single.nextOffset, 3);
  assert.ok(single.matches.every((hit) => hit.path !== "Catalog.json"));

  const combined = await explorer.search({ query: "track_marker 流转状态", limit: 3 });
  assert.equal(combined.matchCount, single.matchCount);
  assert.equal(combined.matches[0].path, "guide.md");
  assert.ok(combined.matches.every((hit) => hit.path !== "Catalog.json"));

  const bestCode = await explorer.search({ query: "track_marker formatStatus", limit: 1 });
  assert.equal(repositoryCitationRef(bestCode.matches[0]), "repository/source.ts#L1-L1");

  const page = await explorer.search({ query: "track_marker", offset: single.matchCount! - 1, limit: 1 });
  assert.equal(page.nextOffset, undefined);
  assert.equal(page.matches[0].excerpt, original);
  assert.equal((await explorer.read({ path: repositoryCitationRef(page.matches[0]) })).citation?.excerpt, original);

  const scoped = await explorer.search({ query: "track_marker", paths: ["Catalog.json"], limit: 1 });
  assert.equal(scoped.matchCount, 1);
  assert.equal(scoped.matches[0].excerpt, original);

  const exact = await explorer.search({ query: "Catalog.json track_marker", limit: 1 });
  assert.equal(exact.matches[0].path, "Catalog.json");
  assert.equal(exact.matches[0].excerpt, original);
  assert.deepEqual(Object.keys(exact.matches[0]).sort(), ["excerpt", "lineEnd", "lineStart", "path", "reason"]);
});
