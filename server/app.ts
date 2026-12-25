import express from "express";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ModelResponseFailure, PiRunner, type PiBranch } from "./piRunner.ts";
import { ConversationStore, failureEvent, positionOf, type StoredRun } from "./conversationStore.ts";
import { KnowledgeError } from "./knowledgeStore.ts";
import { LearningHost } from "./learningHost.ts";
import { ObserverHost } from "./observerHost.ts";
import { assertPiTreeWritable, PiTreeUnavailable } from "./piStorage.ts";
import { createPiInput, samePiInput, type PiUserInput } from "./userInput.ts";
import type { MvpEvent } from "./types.ts";
import {
  createRecoveryCookie, isRecoveryRef, progressReceipt, publishedRecovery, recoveryEvidence, sameOriginRecovery,
  type PublishedRecovery, type RecoveryHistoryPage, type RecoverySnapshot, type RunRecovery,
} from "./runRecovery.ts";

type RunListener = (event: MvpEvent | { lines: string[] }) => void;

type RunRecord = {
  id: string;
  accessToken: string;
  owner?: string;
  events: MvpEvent[];
  listeners: Set<RunListener>;
  stopping?: Promise<boolean>;
  runner?: PiRunner;
  expiresAt?: number;
  expiryTimer?: NodeJS.Timeout;
  recovery?: RunRecovery;
  stored?: StoredRun;
  admission?: Promise<void>;
};

type FollowUpRecord = {
  accessToken: string;
  owner?: string;
  branch: PiBranch;
  expiresAt: number;
  timer: NodeJS.Timeout;
  recovery?: { run: RunRecovery; published: PublishedRecovery };
};
type AppFeatures = { observer?: boolean };
const replayLifetime = 5 * 60_000;
const followUpLifetime = 60 * 60_000;
const maxFollowUps = 512;
const unexpectedRunFailureMessage = "查询失败，请检查服务连接和模型配置。";

export function createApp(
  now = Date.now, clientDist = join(process.cwd(), "dist/client"), stateDir = process.env.QUERYMIND_STATE_DIR,
  features: AppFeatures = {},
) {
  const app = express();
  const runs = new Map<string, RunRecord>();
  const followUps = new Map<string, FollowUpRecord>();
  const recoveryRuns = new Map<string, string>();
  const store = stateDir ? new ConversationStore(stateDir, now, clientDist) : undefined;
  const learning = store && new LearningHost(store, now);
  const observer = store && (features.observer ?? process.env.QUERYMIND_OBSERVER !== "off") ? new ObserverHost(store) : undefined;
  const recoveryCookie = createRecoveryCookie(store?.cookieKey());
  app.locals.conversations = store;
  app.locals.learning = learning;
  app.locals.observer = observer;

  const requestBytes = 64 * 1024;
  const attachmentRequestBytes = 36 * 1024 * 1024;
  const requestBodySizes = new WeakMap<object, number>();
  const recordRequestBytes = (request: object, _response: unknown, buffer: Buffer) => requestBodySizes.set(request, buffer.byteLength);
  const json = express.json({ limit: requestBytes, verify: recordRequestBytes });
  const turnJson = express.json({ limit: attachmentRequestBytes, verify: recordRequestBytes });

  app.use("/api/mvp", (_request, response, next) => {
    response.set({ "cache-control": "no-store", "cross-origin-resource-policy": "same-origin" });
    if (store && !store.hasCurrentAccess()) return response.status(403).json({ error: "workspace changed" });
    next();
  });

  app.get("/api/mvp/sessions", (request, response) => {
    if (!sameOriginRecovery(request)) return response.sendStatus(404);
    const owner = recoveryCookie.ensure(request, response);
    return response.json({ sessions: store?.directory(owner) ?? [] });
  });

  app.post("/api/mvp/sessions/search", json, async (request, response) => {
    if (!sameOriginRecovery(request)) return response.sendStatus(404);
    const query = typeof request.body?.query === "string" ? request.body.query.trim() : "";
    if (!query || query.includes("\0")) return response.status(400).json({ error: "invalid query" });
    const owner = recoveryCookie.read(request);
    if (!store || !owner) return response.json({ matches: [], complete: true });
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const results = await store.searchSessions(owner, query, controller.signal);
    if (!store.hasCurrentAccess()) return response.status(403).json({ error: "workspace changed" });
    return response.json(results);
  });

  app.patch("/api/mvp/sessions/:ref", json, (request, response) => {
    const { ref } = request.params;
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner || !isRecoveryRef(ref)) return response.sendStatus(404);
    const pinned: unknown = request.body?.pinned;
    if (typeof pinned !== "boolean") return response.status(400).json({ error: "invalid pinned value" });
    const code = store.pinSession(owner, ref, pinned);
    if (code === "ok") return response.json({ ok: true });
    return response.status(code === "session_stale" ? 409 : 404).json({ code });
  });

  app.delete("/api/mvp/sessions/:ref", (request, response) => {
    const { ref } = request.params;
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner || !isRecoveryRef(ref)) return response.sendStatus(404);
    const result = store.deleteSession(owner, ref);
    if ("code" in result) {
      return response.status(result.code === "session_stale" || result.code === "session_busy" ? 409 : 404)
        .json({ code: result.code });
    }
    for (const { id } of result.removed) {
      const run = runs.get(id);
      if (run) deleteRun(run);
    }
    if (result.removed.length) learning?.kick();
    return response.json({ removedRefs: result.removed.map(({ ref }) => ref) });
  });

  app.get("/api/mvp/knowledge", (request, response) => {
    if (!store || !sameOriginRecovery(request)) return response.sendStatus(404);
    const owner = recoveryCookie.ensure(request, response);
    if (request.query.q !== undefined && typeof request.query.q !== "string") return response.sendStatus(400);
    return response.json({ items: store.knowledge.list(owner, request.query.q?.trim() ?? "") });
  });

  const positive = (value: unknown) => {
    if (typeof value !== "string" || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw new KnowledgeError("knowledge_invalid", "版本号和来源编号应为正整数。");
    }
    return Number(value);
  };

  app.get("/api/mvp/learning", (request, response) => {
    if (!store || !learning || !sameOriginRecovery(request)) return response.sendStatus(404);
    const owner = recoveryCookie.ensure(request, response);
    return response.json({ items: store.learning.list(owner).map((item) => learning.present(item)) });
  });

  app.get("/api/mvp/learning/:id", async (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !learning || !owner || !isRecoveryRef(request.params.id)) return response.sendStatus(404);
    const item = await store.learning.detail(owner, request.params.id);
    return item ? response.json(learning.present(item)) : response.sendStatus(404);
  });

  app.get("/api/mvp/learning/:id/sources/:index", async (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner || !isRecoveryRef(request.params.id)) return response.sendStatus(404);
    const text = await store.learning.source(owner, request.params.id, positive(request.params.index));
    return text === undefined ? response.sendStatus(404) : response.json({ text });
  });

  app.post("/api/mvp/learning/:id", json, (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !learning || !owner || !isRecoveryRef(request.params.id)) return response.sendStatus(404);
    if (!request.is("application/json")) return response.sendStatus(400);
    const action: unknown = request.body?.action;
    if (action !== "pause" && action !== "resume" && action !== "cancel") return response.sendStatus(400);
    const item = learning.control(owner, request.params.id, action);
    return item ? response.json(item) : response.sendStatus(404);
  });

  app.get("/api/mvp/knowledge/:id", (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner) return response.sendStatus(404);
    const version = request.query.version === undefined ? undefined : positive(request.query.version);
    return response.json(store.knowledge.detail(owner, request.params.id, version));
  });

  app.get("/api/mvp/knowledge/:id/versions/:version/sources/:index", async (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner) return response.sendStatus(404);
    const { id, version, index } = request.params;
    const text = await store.knowledge.source({ owner }, id, positive(version), positive(index));
    if (!store.hasCurrentAccess()) return response.sendStatus(403);
    return response.json({ text });
  });

  app.post("/api/mvp/knowledge/:id", (request, response, next) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner) return response.sendStatus(404);
    const limit = requestBytes + store.knowledge.editorBytes(owner, request.params.id);
    return express.json({ limit })(request, response, next);
  }, (request, response) => {
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!store || !owner) return response.sendStatus(404);
    if (!store.hasCurrentAccess()) return response.status(403).json({ error: "workspace changed" });
    if (!request.is("application/json") || !request.body || typeof request.body !== "object" ||
      Array.isArray(request.body)) return response.sendStatus(400);
    store.changeKnowledge(owner, request.params.id, request.body);
    if (["delete", "exclude", "withdraw"].includes(request.body.action)) stopRevokedRuns();
    learning?.kick();
    return response.json({ ok: true });
  });

  app.post("/api/mvp/turns", turnJson, async (request, response) => {
    if (!sameOriginRecovery(request)) return response.sendStatus(404);
    const questionText = typeof request.body?.question === "string" ? request.body.question : "";
    const parsedInput = createPiInput(questionText, request.body?.images);
    if (!parsedInput) return response.status(400).json({ error: "question or supported images are required" });
    const allowLarge: unknown = request.body?.allowLarge;
    if (allowLarge !== undefined && allowLarge !== true) return response.status(400).json({ error: "invalid large input flag" });
    if (!Array.isArray(request.body?.images)) {
      const bodyBytes = requestBodySizes.get(request) ?? Buffer.byteLength(JSON.stringify(request.body));
      if (allowLarge !== true && bodyBytes > requestBytes) {
        return response.status(413).json({ error: "request is too large" });
      }
      if (allowLarge === true && bodyBytes > 3 * 1024 * 1024) {
        return response.status(413).json({ error: "text attachment is too large" });
      }
    }
    const { question, content } = parsedInput;
    const mode: unknown = request.body?.mode;
    if (mode !== undefined && mode !== "enterprise") return response.status(400).json({ error: "invalid mode" });
    const pinned: unknown = request.body?.pinned;
    if (pinned !== undefined && pinned !== true) return response.status(400).json({ error: "invalid pinned value" });
    const parent: unknown = request.body?.parent;
    const ref: unknown = request.body?.recoveryRef;
    if (ref !== undefined && (!isRecoveryRef(ref) || !sameOriginRecovery(request))) {
      return response.status(400).json({ error: "invalid recovery reference" });
    }
    if (parent !== undefined && !isRunReference(parent)) {
      return response.status(400).json({ error: "parent runId and accessToken are required" });
    }
    const requestedParent = isRunReference(parent) ? parent : undefined;
    const fork: unknown = request.body?.fork;
    if (fork !== undefined && (fork !== true || !requestedParent)) {
      return response.status(400).json({ error: "fork requires a parent run" });
    }
    const browserOwner = sameOriginRecovery(request) ? recoveryCookie.read(request) : undefined;
    let durableParent = store && requestedParent && browserOwner ? store.byId(browserOwner, requestedParent.runId) : undefined;
    if (durableParent?.background) return response.status(404).json({ error: "parent run not found" });
    if (store && (isRecoveryRef(ref) || durableParent)) {
      if (requestedParent && (!durableParent || store.reference(durableParent).accessToken !== requestedParent.accessToken)) {
        return response.status(403).json({ error: "parent run access denied" });
      }
      if (durableParent) durableParent = await store.settled(durableParent);
      if (durableParent && !store.canOpen(durableParent)) return response.status(403).json({ code: "knowledge_unavailable" });
      if (durableParent && (durableParent.mode ?? undefined) !== mode) {
        return response.status(409).json({ error: "conversation mode mismatch" });
      }
      if (durableParent && !positionOf(durableParent)) return response.status(409).json({ error: "parent run has no published answer" });
      const owner = browserOwner ?? recoveryCookie.ensure(request, response);
      const requestRef = isRecoveryRef(ref) ? ref : randomUUID();
      let saved = store.byRef(owner, requestRef);
      if (!saved && durableParent) {
        if (store.readOnly(durableParent.tree)) return readOnly(response);
        try {
          await assertPiTreeWritable(store.file(durableParent));
        } catch {
          return readOnly(response);
        }
        // Another request might have won admission during the Pi inspection.
        saved = store.byRef(owner, requestRef);
      }
      if (saved) {
        if (saved.deleted) return response.status(404).json({ code: "session_deleted" });
        if (saved.background) return response.status(404).json({ error: "conversation unavailable" });
        saved = await store.settled(saved);
        if (saved.deleted) return response.status(404).json({ code: "session_deleted" });
        if (!store.canOpen(saved)) return response.status(404).json({ code: "knowledge_unavailable" });
        const existingTurn = await store.turn(saved);
        if ((saved.mode ?? undefined) !== mode || (saved.parentId ?? undefined) !== requestedParent?.runId ||
          existingTurn.question !== question || !samePiInput(existingTurn.content ?? existingTurn.question, content)) {
          return response.status(409).json({ error: "recovery reference already in use" });
        }
        const pending = runs.get(saved.id)?.admission;
        if (pending) {
          try { await pending; } catch { return response.status(503).json({ error: "admission unavailable" }); }
        }
        if (!store.canOpen(saved)) return response.status(404).json({ code: "knowledge_unavailable" });
        if (!store.retryEmpty(saved)) {
          if (!store.byId(owner, saved.id)?.submissionId) return response.status(409).json({ error: "admission unavailable" });
          return response.status(202).json(store.reference(saved));
        }
        saved = store.byId(owner, saved.id)!;
      } else {
        if (durableParent && !store.canOpen(durableParent)) return response.status(403).json({ code: "knowledge_unavailable" });
        saved = store.claim(owner, requestRef, question, durableParent, mode,
          { pinned: pinned === true, fork: fork === true }, content);
      }
      const { runId, accessToken } = store.reference(saved);
      const run: RunRecord = { id: runId, accessToken, owner, stored: saved, events: [], listeners: new Set() };
      runs.set(run.id, run);
      emit(run, "run.started", { runId });
      void runTurn(run, content, undefined, durableParent);
      try {
        await run.admission;
      } catch (error) {
        if (error instanceof PiTreeUnavailable) return readOnly(response);
        return response.status(503).json({ error: "admission unavailable" });
      }
      return response.status(202).json({ runId, accessToken });
    }
    if (mode === "enterprise") return response.status(400).json({ error: "enterprise requires a durable conversation" });
    if (pinned === true) return response.status(400).json({ error: "pin requires a durable conversation" });
    if (fork === true) return response.status(400).json({ error: "fork requires a durable conversation" });
    let previous: FollowUpRecord | undefined;
    if (parent !== undefined) {
      if (!isRunReference(parent)) return response.status(400).json({ error: "parent runId and accessToken are required" });
      previous = getFollowUp(parent.runId);
      const parentRun = previous ? undefined : getRun(parent.runId);
      const accessToken = previous?.accessToken ?? parentRun?.accessToken;
      if (!accessToken) return response.status(404).json({ error: "parent run not found or expired" });
      if (parent.accessToken !== accessToken) return response.status(403).json({ error: "parent run access denied" });
      if (parentRun?.events.at(-1)?.type === "run.completed") return response.status(404).json({ error: "parent run not found or expired" });
      if (!previous) return response.status(409).json({ error: "parent run has no published result" });
      const owner = previous.owner;
      if (owner && (!sameOriginRecovery(request) || recoveryCookie.read(request) !== owner)) {
        return response.status(403).json({ error: "parent run access denied" });
      }
    }
    let recovery: RunRecovery | undefined;
    if (ref !== undefined) {
      if (!isRecoveryRef(ref) || !sameOriginRecovery(request)) return response.status(400).json({ error: "invalid recovery reference" });
      const owner = recoveryCookie.ensure(request, response);
      if (recoveryRuns.has(recoveryKey(owner, ref))) return response.status(409).json({ error: "recovery reference already in use" });
      const startedAt = now();
      recovery = { owner, ref, question, content, parentId: isRunReference(parent) ? parent.runId : undefined,
        startedAt, waitMs: 0 };
    }
    const run: RunRecord = {
      id: randomUUID(), accessToken: randomUUID(), events: [], listeners: new Set(), recovery,
      // A continuation may omit the refresh index. It still inherits its parent's owner.
      owner: previous?.owner ?? recovery?.owner,
    };
    runs.set(run.id, run);
    if (recovery) recoveryRuns.set(recoveryKey(recovery.owner, recovery.ref), run.id);
    emit(run, "run.started", { runId: run.id });
    void runTurn(run, content, previous?.branch);
    return response.status(202).json({ runId: run.id, accessToken: run.accessToken });
  });

  app.get("/api/mvp/recovery/:ref", async (request, response) => {
    response.set({ "cache-control": "no-store", "cross-origin-resource-policy": "same-origin" });
    const { ref } = request.params;
    const owner = sameOriginRecovery(request) && recoveryCookie.read(request);
    if (!owner || !isRecoveryRef(ref)) return response.status(404).json({ error: "conversation unavailable" });
    if (store) {
      let saved = store.byRef(owner, ref);
      if (saved?.deleted) return response.status(404).json({ code: "session_deleted" });
      if (!saved || saved.background || !store.canOpen(saved)) return response.status(404).json({ error: "conversation unavailable" });
      saved = await store.settled(saved);
      if (saved.deleted) return response.status(404).json({ code: "session_deleted" });
      return response.json(request.query.history === "older" ? await store.history(saved) : await store.snapshot(saved));
    }
    const id = recoveryRuns.get(recoveryKey(owner, ref));
    const run = id ? getRun(id) : undefined;
    const completed = id ? getFollowUp(id) : undefined;
    const recovery = completed?.recovery?.run ?? run?.recovery;
    const accessToken = completed?.accessToken ?? run?.accessToken;
    if (!id || !accessToken || !recovery || recovery.owner !== owner) return response.status(404).json({ error: "conversation unavailable" });
    if (!completed && run?.events.at(-1)?.type === "run.completed") return response.status(404).json({ error: "conversation unavailable" });

    if (request.query.history === "older") {
      if (!completed?.recovery) return response.status(404).json({ error: "conversation unavailable" });
      return response.json(recoveryHistory(recovery.parentId, owner));
    }
    const common = {
      run: { runId: id, accessToken },
      hasParent: Boolean(recovery.parentId), parent: recoveryParent(recovery.parentId, owner),
      question: recovery.question, content: recovery.content, startedAt: recovery.startedAt, waitMs: recovery.waitMs,
      ...recoveryHistory(recovery.parentId, owner),
    };
    const published = completed?.recovery?.published;
    const snapshot: RecoverySnapshot | undefined = published
      ? { ...common, published: recoveryView(published, run) }
      : run ? { ...common, events: run.events,
        activeWaitMs: run.runner ? Math.max(0, now() - recovery.startedAt) : null } : undefined;
    if (!snapshot) return response.status(404).json({ error: "conversation unavailable" });
    return response.json(snapshot);
  });

  app.get("/api/mvp/runs/:runId/events", async (request, response) => {
    if (!sameOriginRecovery(request)) return response.sendStatus(404);
    const id = request.params.runId;
    let run = getRun(id);
    const owner = recoveryCookie.read(request);
    if (run?.owner && run.owner !== owner) return response.status(403).json({ error: "run access denied" });
    if (!run && store && owner) {
      let saved = store.byId(owner, id);
      if (saved && !saved.background && !saved.deleted) {
        const { accessToken } = store.reference(saved);
        if (request.query.accessToken !== accessToken) return response.status(403).json({ error: "run access denied" });
        saved = await store.settled(saved);
        if (saved.deleted) return response.status(404).json({ error: "run not found" });
        run = { id, accessToken, owner, stored: saved, events: await store.events(saved), listeners: new Set() };
      }
    }
    if (!run || (run.stored && !store?.canReplay(run.stored))) return response.status(404).json({ error: "run not found" });
    if (request.query.accessToken !== run.accessToken) return response.status(403).json({ error: "run access denied" });
    response.status(200).set({ "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    response.flushHeaders();
    const after = Number(request.get("Last-Event-ID") ?? request.query.after ?? 0);
    const send = (event: MvpEvent) => response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    for (const event of run.events) if (event.id > after) send(event);
    if (!run.runner) return response.end();
    const listener: RunListener = (event) => {
      if ("id" in event) send(event);
      // Live Pi progress leaves the replay cursor unchanged.
      else response.write(`event: pi.progress\ndata: ${JSON.stringify(event)}\n\n`);
      if (!run.runner) {
        run.listeners.delete(listener);
        response.end();
      }
    };
    run.listeners.add(listener);
    response.on("close", () => run.listeners.delete(listener));
  });

  app.post("/api/mvp/runs/:runId/stop", json, (request, response) => {
    if (!sameOriginRecovery(request)) return response.sendStatus(404);
    const run = getRun(request.params.runId);
    if (!run) return response.status(404).json({ error: "run not found" });
    if (request.body?.accessToken !== run.accessToken || (run.owner && recoveryCookie.read(request) !== run.owner)) {
      return response.status(403).json({ error: "run access denied" });
    }
    if (!run.runner) return response.status(409).json({ error: "run has ended" });
    if (!requestStop(run)) return response.status(409).json({ error: "run has ended" });
    return response.status(202).json({ accepted: true });
  });

  app.use("/api/mvp", ((error, _request, response, _next) => {
    if (response.headersSent) return response.end();
    if (error instanceof KnowledgeError) {
      const status = error.code === "knowledge_conflict" ? 409 : error.code === "knowledge_unavailable" ? 404 : 400;
      return response.status(status).json({ code: error.code, error: error.message });
    }
    // A rejected input never entered the admission path. Preserve 4xx so
    // clients can edit it instead of looking for a lost submission.
    if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
      return response.status(error.status).json({ error: "invalid request" });
    }
    return response.status(503).json({ error: "conversation unavailable" });
  }) satisfies express.ErrorRequestHandler);

  if (existsSync(clientDist)) {
    const sendWorkspace: express.RequestHandler = (request, response) => {
      response.set("cache-control", "no-store");
      if (sameOriginRecovery(request)) recoveryCookie.ensure(request, response);
      return response.sendFile(join(clientDist, "index.html"));
    };
    app.get(["/", "/index.html"], sendWorkspace);
    app.use(express.static(clientDist, { index: false, maxAge: "1y", immutable: true }));
    app.get("*splat", sendWorkspace);
  }

  return app;

  function stopRevokedRuns() {
    if (!store) return;
    for (const run of runs.values()) {
      if (run.stored && !store.canReplay(run.stored)) {
        if (run.runner) requestStop(run);
        else deleteRun(run);
      }
    }
  }

  function requestStop(run: RunRecord) {
    if (run.stopping) return true;
    if (!run.runner || (run.stored && !store!.requestStop(run.stored))) return false;
    run.stopping = run.runner.cancel().catch(() => false);
    emit(run, "run.stopping", {});
    return true;
  }

  function readOnly(response: express.Response) {
    return response.status(409).json({ error: "conversation read only", code: "tree_read_only" });
  }

  function emit(run: RunRecord, type: string, data: Record<string, unknown>) {
    const event = { id: run.events.length + 1, type, data } satisfies MvpEvent;
    if (run.stored && ((run.runner && type !== "view.ready") || type === "run.started")) {
      store!.progress(run.stored, event);
    }
    run.events.push(event);
    for (const listener of run.listeners) listener(event);
  }

  async function runTurn(run: RunRecord, input: PiUserInput, parent?: PiBranch, durableParent?: StoredRun) {
    const saved = run.stored;
    const runner = run.runner = new PiRunner(undefined, saved && store ? {
      file: store.file(saved), runId: run.id, requestId: saved.ref, archive: store.archive(saved),
      parent: durableParent && positionOf(durableParent),
    } : undefined);
    const leaveForeground = learning?.enterForeground();
    const leaveObserverForeground = observer?.enterForeground();
    // An accepted stop owns the terminal event, even if Pi returns a late answer.
    const progress = (type: string, data: Record<string, unknown>) => {
      if (run.runner && !run.stopping) emit(run, type, data);
    };
    let terminal: Pick<MvpEvent, "type" | "data"> = { type: "run.failed", data: { error: unexpectedRunFailureMessage } };
    try {
      emit(run, "agent.started", {});
      const running = runner.run(input, {
        onToolRoundProgress: (lines) => {
          if (!run.listeners.size || run.runner !== runner || run.stopping || runs.get(run.id) !== run) return;
          if (store && !(saved ? store.canOpen(saved) : store.hasCurrentAccess())) return;
          for (const listener of run.listeners) listener({ lines });
        },
        onToolStart: (tool) => progress("tool.started", { tool }),
        onToolResult: (tool, result) => progress("tool.result", { tool, result: progressReceipt(result) }),
        onState: (status, { tool }) => progress("run.state", { status, tool }),
      }, parent);
      if (saved && store) {
        run.admission = runner.admitted().then((admitted) => {
          if (!admitted) throw new Error("未受理。");
          store.admitted(saved, admitted);
        });
      }
      const [output] = await Promise.all([running, run.admission]);

      if (run.stopping) return;
      const { answer, result } = output;
      if (output.status === "ready" && (answer.trim() || result?.openui)) {
        if (result?.openui && (!result.validation?.ok || !result.resultId || !result.complete)) return;
        const evidence = recoveryEvidence(output.evidence);
        if (saved && store) {
          const position = runner.position();
          if (!position || !store.publish(saved, position, runner.originalAnswer ?? answer)) return;
          observer?.enqueue(saved);
        } else {
          rememberFollowUp(run, runner.branch(), answer, evidence, result?.openui);
        }
        if (result?.openui) {
          const { openui, resultId, columns, rowCount, complete } = result;
          emit(run, "view.ready", { openui, result: { resultId, columns, rowCount, complete, evidence } });
        }
        const citations = saved && store ? store.citationData(saved) : {};
        if (citations.knowledge?.some((item) => item.action === "withdraw")) stopRevokedRuns();
        terminal = { type: "run.completed", data: { answer, evidence, ...citations } };
      }
    } catch (error) {
      const code = error instanceof ModelResponseFailure || error instanceof KnowledgeError ? error.code : undefined;
      terminal = { type: "run.failed", data: { error: unexpectedRunFailureMessage, code } };
    } finally {
      try {
        if (run.stopping) {
          terminal = { type: await run.stopping ? "run.stopped" : "run.stop_unconfirmed", data: {} };
        }
        if (saved && store && terminal.type !== "run.completed") {
          const state = terminal.type === "run.stopped" ? "stopped" : terminal.type === "run.stop_unconfirmed" ? "stop_unconfirmed" : "failed";
          const code = store.canOpen(saved) ? terminal.data.code as string | undefined : "knowledge_unavailable";
          terminal = failureEvent(store.finish(saved, state, code));
        }
        run.runner = undefined;
        run.stopping = undefined;
        if (run.recovery) run.recovery.waitMs = Math.max(0, now() - run.recovery.startedAt);
        emit(run, terminal.type, terminal.data);
        run.listeners.clear();
        expireAfter(run, replayLifetime);
      } finally {
        try {
          await runner.close();
        } catch {
          // The terminal event and publication already have their own receipts.
        } finally {
          leaveForeground?.();
          leaveObserverForeground?.();
        }
      }
    }
  }

  function getRun(id: string): RunRecord | undefined {
    const run = runs.get(id);
    if (run?.expiresAt !== undefined && run.expiresAt <= now()) {
      deleteRun(run);
      return undefined;
    }
    return run;
  }

  function getFollowUp(id: string): FollowUpRecord | undefined {
    const record = followUps.get(id);
    if (record && record.expiresAt <= now()) {
      deleteFollowUp(id);
      return undefined;
    }
    return record;
  }

  function rememberFollowUp(
    { id, accessToken, owner, recovery }: RunRecord, branch: PiBranch, answer: string,
    evidence: ReturnType<typeof recoveryEvidence>, openui?: string,
  ) {
    if (followUps.size >= maxFollowUps) {
      const oldest = followUps.keys().next().value;
      if (oldest !== undefined) deleteFollowUp(oldest);
    }
    const timer = setTimeout(() => deleteFollowUp(id), followUpLifetime).unref();
    followUps.set(id, { accessToken, owner, branch, expiresAt: now() + followUpLifetime, timer,
      recovery: recovery && { run: recovery, published: publishedRecovery(recovery, answer, evidence, openui) } });
  }

  function deleteFollowUp(id: string) {
    const record = followUps.get(id);
    if (record) {
      clearTimeout(record.timer);
      record.branch.release();
    }
    followUps.delete(id);
    pruneRecoveryIndex(id, record?.recovery?.run);
  }

  function expireAfter(run: RunRecord, lifetime: number) {
    if (run.expiryTimer) clearTimeout(run.expiryTimer);
    run.expiresAt = now() + lifetime;
    run.expiryTimer = setTimeout(() => deleteRun(run), lifetime).unref();
  }

  function deleteRun(run: RunRecord) {
    if (run.expiryTimer) clearTimeout(run.expiryTimer);
    runs.delete(run.id);
    pruneRecoveryIndex(run.id, run.recovery);
  }

  function pruneRecoveryIndex(id: string, recovery?: RunRecovery) {
    if (recovery && !runs.has(id) && !followUps.has(id)) recoveryRuns.delete(recoveryKey(recovery.owner, recovery.ref));
  }

  function ownedFollowUp(id: string, owner: string) {
    const entry = getFollowUp(id);
    return entry?.recovery?.run.owner === owner ? { ...entry, recovery: entry.recovery } : undefined;
  }

  function recoveryParent(id: string | undefined, owner: string) {
    const parent = id && ownedFollowUp(id, owner);
    return id && parent ? { runId: id, accessToken: parent.accessToken } : undefined;
  }

  function recoveryHistory(parentId: string | undefined, owner: string): RecoveryHistoryPage {
    const previous: RecoveryHistoryPage["previous"] = [];
    let id = parentId;
    let oldestRef: string | undefined;
    while (id && previous.length < 4) {
      const entry = ownedFollowUp(id, owner);
      if (!entry) break;
      const { run: recovery, published } = entry.recovery;
      previous.unshift({
        transcript: recoveryView(published, published.openui === null ? getRun(id) : undefined),
        startedAt: recovery.startedAt, waitMs: recovery.waitMs, hasParent: Boolean(recovery.parentId),
      });
      oldestRef = recovery.ref;
      id = recovery.parentId;
    }
    // The next page reads the ancestors of this page's oldest visible turn.
    return { previous, olderRef: id && oldestRef && ownedFollowUp(id, owner) ? oldestRef : undefined };
  }
}

function recoveryView(published: PublishedRecovery, run?: RunRecord) {
  const event = published.openui === null ? run?.events.at(-2) : undefined;
  return event?.type === "view.ready" && typeof event.data.openui === "string"
    ? { ...published, openui: event.data.openui }
    : published;
}

function recoveryKey(owner: string, ref: string) {
  return `${owner}/${ref}`;
}

function isRunReference(value: unknown): value is { runId: string; accessToken: string } {
  if (!value || typeof value !== "object") return false;
  const { runId, accessToken } = value as Record<string, unknown>;
  return typeof runId === "string" && Boolean(runId.trim()) && typeof accessToken === "string" && Boolean(accessToken.trim());
}
