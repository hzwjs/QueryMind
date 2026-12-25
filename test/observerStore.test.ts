import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConversationStore } from "../server/conversationStore.ts";

test("a running observer is requeued after the directory restarts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "querymind-observer-store-"));
  const owner = "member";
  const store = new ConversationStore(dir, Date.now);
  await store.ready;
  const source = store.claim(owner, randomUUID(), "来源会话");
  const db = new DatabaseSync(join(dir, "directory.sqlite"));
  const scope = String(db.prepare("SELECT scope FROM runs WHERE id=?").get(source.id)?.scope);
  const observerRun = randomUUID();
  const now = Date.now();
  db.prepare(`INSERT INTO runs(id,scope,owner,tree,ref,parentId,title,startedAt,state,mode,background)
    VALUES(?,?,?,?,?,?,?,?, 'running', ?, 1)`).run(
    observerRun, scope, owner, observerRun, observerRun, null, "观察会话", now, null,
  );
  const job = randomUUID();
  db.prepare(`INSERT INTO observer_jobs(id,scope,owner,sourceRunId,mode,selections,status,runId,createdAt,updatedAt)
    VALUES(?,?,?,?,?,'[]','running',?,?,?)`).run(job, scope, owner, source.id, "personal", observerRun, now, now);
  db.close();
  store.close();

  const restarted = new ConversationStore(dir, Date.now);
  await restarted.ready;
  t.after(async () => {
    restarted.close();
    await rm(dir, { recursive: true, force: true });
  });

  const task = restarted.observer.get(job);
  assert.equal(task?.status, "waiting");
  assert.equal(task?.run, undefined);
  const check = new DatabaseSync(join(dir, "directory.sqlite"), { readOnly: true });
  const recovered = check.prepare("SELECT state,code,blocked FROM runs WHERE id=?").get(observerRun) as {
    state: string; code: string; blocked: number;
  };
  check.close();
  assert.equal(recovered.state, "interrupted");
  assert.equal(recovered.code, "observer_interrupted");
  assert.equal(recovered.blocked, 1);
});
