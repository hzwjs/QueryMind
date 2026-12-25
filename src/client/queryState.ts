import type { MvpEvent } from "../../server/types.ts";
import type { RecoveryHistoryPage, RecoverySnapshot, RunReference } from "../../server/runRecovery.ts";
import type { KnowledgeCitation } from "../../server/knowledgeTypes.ts";
import type { LearningCitation } from "../../server/learningTypes.ts";
import { isSessionRef, type SessionMode } from "./queryRecovery.ts";
import { imagesFromContent, type QueryImage } from "./input.ts";

type RepositorySource = { path: string; ranges: string[] };
type QueryError = { message: string; primaryAction?: "edit" | "retry"; parentUnavailable?: true };

type Transcript = Pick<QueryState, "question" | "answer" | "sources" | "knowledge" | "learning"> &
  Partial<Pick<QueryState, "openui" | "waitMs">> & {
    id: number;
    ref?: string;
    startedAt?: number | null;
    images?: QueryImage[];
  };

export type QueryState = {
  phase: "idle" | "restoring" | "running" | "stopping" | "completed" | "failed" | "stopped" | "stop_unconfirmed" | "disconnected";
  question: string;
  canStop?: boolean;
  retryable?: boolean;
  readOnly?: boolean;
  ref?: string;
  viewUnavailable?: boolean;
  historyUnavailable?: true;
  historyPending?: boolean;
  answer: string;
  openui: string | null;
  error: QueryError | null;
  progress?: string[];
  sources: RepositorySource[];
  knowledge?: KnowledgeCitation[];
  learning?: LearningCitation[];
  previous: Transcript[];
  id: number;
  startedAt: number | null;
  waitStartedAt: number | null;
  waitMs: number;
  images?: QueryImage[];
};

type Run = RunReference;
type SubmitIntent = "new" | "followup" | "revision";
type EventStream = Pick<EventSource, "onmessage" | "onerror" | "close"> & {
  addEventListener?: (type: "pi.progress", listener: (event: Event) => void) => void;
};
type Recovery = {
  initial: { ref?: string; mode?: SessionMode };
  fetch: typeof fetch;
  newRef: () => string | undefined;
  begin: (ref: string | undefined, keepDraft: boolean) => void | (() => void);
  forgetRef: () => void;
  setMode?: (mode: SessionMode) => void;
  draftOptions?: () => { pinned?: true; fork?: true };
  onDeleted?: (ref: string) => void;
};
type Transport = { post: typeof fetch; openEvents: (url: string) => EventStream; recovery?: Recovery };
type Session = {
  run?: Run;
  parent?: Run;
  recoveryRef?: string;
  request?: AbortController;
  stream?: EventStream;
  cursor: number;
  pendingView?: { openui: string; sources: RepositorySource[] };
  stopRequest?: AbortController;
  stopAccepted?: boolean;
  submissionUnconfirmed?: boolean;
  retryAdmission?: boolean;
  images?: QueryImage[];
  allowLarge?: boolean;
};

const emptyState: QueryState = {
  phase: "idle",
  question: "",
  answer: "",
  openui: null,
  error: null,
  sources: [],
  previous: [],
  id: 0,
  startedAt: null,
  waitStartedAt: null,
  waitMs: 0,
};

const maxRequestBytes = 64 * 1024;
const attachmentRequestBytes = 36 * 1024 * 1024;
export const readOnlyMessage = "原查询可能正在执行。此会话仅供查看。";

export function canReviseTurn(phase: QueryState["phase"]) {
  return phase === "failed" || phase === "stopped" || phase === "stop_unconfirmed";
}

function updatesResult(tool: unknown) {
  return tool === "execute_sql" || tool === "validate_result" || tool === "render_openui";
}

// Run references with access tokens stay in the controller.
export function createQueryController({ post, openEvents, recovery }: Transport) {
  const initialRef = recovery?.initial.ref;
  let mode = recovery?.initial.mode;
  const restoringState: QueryState = { ...emptyState, phase: "restoring" };
  let state = initialRef ? restoringState : emptyState;
  let session: Session | undefined;
  let prior: Transcript[] = [];
  let historyRequest: AbortController | undefined;
  let accessNeedsCheck = false;
  let nextId = 0;
  let replaying = false;
  const listeners = new Set<() => void>();

  function publish(next: QueryState) {
    state = next;
    if (!replaying) listeners.forEach((listener) => listener());
  }

  function closeStream(current: Session) {
    const stream = current.stream;
    current.stream = undefined;
    stream?.close();
  }

  function release() {
    const previous = session;
    session = undefined;
    if (!previous) return;
    previous.request?.abort();
    previous.stopRequest?.abort();
    closeStream(previous);
  }

  function pauseTimer() {
    return {
      waitStartedAt: null,
      waitMs: state.waitMs + (state.waitStartedAt === null ? 0 : Math.max(0, Date.now() - state.waitStartedAt)),
    };
  }

  function finish(
    current: Session,
    phase: "completed" | "failed" | "stopped" | "stop_unconfirmed",
    changes: Partial<Pick<QueryState, "answer" | "openui" | "error" | "sources" | "knowledge" | "learning" | "readOnly" | "retryable">> = {},
  ) {
    closeStream(current);
    current.pendingView = undefined;
    if (phase !== "completed") current.run = undefined;
    publish({ ...state, openui: null, progress: undefined, phase, canStop: false, error: null, ...pauseTimer(), ...changes });
  }

  function accessUnavailable(message: string, phase: "failed" | "stopped" | "stop_unconfirmed" = "failed") {
    abortHistoryRestore();
    release();
    accessNeedsCheck = false;
    prior = [];
    recovery?.forgetRef();
    publish({ ...emptyState, id: state.id, phase, retryable: false,
      ...(phase === "stop_unconfirmed" ? { readOnly: true } : {}),
      error: { message, primaryAction: "edit", parentUnavailable: true } });
  }

  function disconnect(current: Session) {
    closeStream(current);
    const message = current.submissionUnconfirmed ? "提交状态待确认。请重新连接查看原问答。"
      : current.stopAccepted || current.stopRequest ? "连接中断。请重新连接核对停止状态。"
      : current.run ? "连接中断。请重新连接查看进度。" : "未能恢复本次问答。请重新连接或新建会话。";
    publish({ ...state, phase: "disconnected", canStop: false, openui: null, progress: undefined, error: { message }, ...pauseTimer() });
  }

  function watch(current: Session) {
    const run = current.run;
    if (!run) return;
    const cursor = current.cursor;
    const params = new URLSearchParams({ accessToken: run.accessToken, after: String(cursor) });
    try {
      const stream = openEvents(`/api/mvp/runs/${encodeURIComponent(run.runId)}/events?${params}`);
      current.stream = stream;
      stream.onmessage = (message) => {
        if (current !== session || current.stream !== stream) return;
        const event = parseEvent(message.data);
        if (event) applyEvent(current, event);
        else disconnect(current);
      };
      stream.addEventListener?.("pi.progress", (event) => {
        if (current !== session || current.stream !== stream || state.phase !== "running" || accessNeedsCheck ||
            !(event instanceof MessageEvent) || typeof event.data !== "string") return;
        const lines = parseProgressLines(event.data);
        if (lines?.length) publish({ ...state, progress: [...(state.progress ?? []), ...lines] });
      });
      stream.onerror = () => {
        if (current === session && current.stream === stream) disconnect(current);
      };
    } catch {
      disconnect(current);
    }
  }

  function applyEvent(current: Session, event: MvpEvent) {
    if (event.id <= current.cursor) return;
    if (event.id !== current.cursor + 1 ||
        (event.type === "run.started" && event.data.runId !== current.run?.runId)) {
      disconnect(current);
      return;
    }
    current.cursor = event.id;

    switch (event.type) {
      case "run.state":
        if (event.data.status === "failed") current.pendingView = undefined;
        break;
      case "tool.started":
        if (updatesResult(event.data.tool)) current.pendingView = undefined;
        break;
      case "view.ready": {
        if (current.stopAccepted) break;
        const openui = nonEmptyText(event.data.openui);
        const result = isRecord(event.data.result) ? event.data.result : undefined;
        current.pendingView = openui ? { openui, sources: repositorySources(result?.evidence) } : undefined;
        break;
      }
      case "run.stopping":
        current.stopAccepted = true;
        publish({ ...state, phase: "stopping", canStop: false, error: null, progress: undefined });
        break;
      case "run.stopped":
        if (event.data.code === "knowledge_unavailable") {
          accessUnavailable("本轮已停止。这段会话的知识依据已无法访问。可在新会话中继续。", "stopped");
          break;
        }
        finish(current, "stopped", { error: { message: "本轮已停止。", primaryAction: "retry" } });
        break;
      case "run.stop_unconfirmed":
        if (event.data.code === "knowledge_unavailable") {
          accessUnavailable("后台查询停止情况未确认。原查询可能正在执行。这段会话的知识依据已无法访问。", "stop_unconfirmed");
          break;
        }
        finish(current, "stop_unconfirmed", {
          readOnly: true, retryable: false, error: { message: "后台查询停止情况未确认。原查询可能正在执行。" },
        });
        break;
      case "run.completed":
        if (current.stopAccepted) break;
        if (accessNeedsCheck && current.recoveryRef) {
          void restore(current.recoveryRef, false, true);
          break;
        }
        finish(current, "completed", {
          answer: typeof event.data.answer === "string" ? event.data.answer : "",
          openui: current.pendingView?.openui ?? null,
          sources: groupSources([...repositorySources(event.data.evidence), ...(current.pendingView?.sources ?? [])]),
          knowledge: knowledgeCitations(event.data.knowledge),
          learning: learningCitations(event.data.learning),
        });
        break;
      case "run.failed": {
        const { code } = event.data;
        if (code === "knowledge_unavailable") {
          accessUnavailable("这段会话的知识依据已无法访问。可在新会话中继续。");
          break;
        }
        current.retryAdmission = code === "not_admitted";
        const readOnly = code === "execution_unconfirmed" || state.readOnly;
        finish(current, "failed", {
          readOnly, retryable: readOnly ? false : state.retryable,
          error: readOnly ? { message: readOnlyMessage } : queryFailure(code),
        });
        break;
      }
    }
  }

  async function send(current: Session, body: string, restoreEntry: void | (() => void)) {
    const request = new AbortController();
    current.request = request;
    try {
      const response = await post("/api/mvp/turns", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: request.signal,
      });
      if (current !== session) return;
      if (!response.ok) {
        if (response.status === 403 || response.status === 404 || response.status === 409) {
          const payload = await response.json().catch(() => undefined) as { code?: unknown } | undefined;
          if (current !== session) return;
          if (payload?.code === "knowledge_unavailable") {
            accessUnavailable("这段会话的知识依据已无法访问。可在新会话中继续。");
            return;
          }
          if (payload?.code === "knowledge_conflict") {
            finish(current, "failed", { error: queryFailure(payload.code) });
            return;
          }
          if (payload?.code === "tree_read_only") {
            finish(current, "failed", { readOnly: true, retryable: false, error: { message: readOnlyMessage } });
            return;
          }
        }
        if (response.status >= 500 && recoverSubmission(current)) return;
        if (response.status === 400 || response.status === 413) restoreEntry?.();
        finish(current, "failed", { error: submissionFailure(response.status, Boolean(current.parent)) });
        return;
      }
      const handle: unknown = await response.json();
      if (current !== session) return;
      if (!isRun(handle)) {
        if (recoverSubmission(current)) return;
        finish(current, "failed", { error: { message: "未收到有效回执。请重试原问题。", primaryAction: "retry" } });
        return;
      }
      current.run = handle;
      publish({ ...state, canStop: true });
      if (current === session) watch(current);
    } catch {
      if (current === session && !recoverSubmission(current)) {
        disconnect(current);
      }
    } finally {
      if (current.request === request) current.request = undefined;
    }
  }

  function recoverSubmission(current: Session) {
    if (!current.recoveryRef) return false;
    void restore(current.recoveryRef, true);
    return true;
  }

  async function stop() {
    const current = session;
    const run = current?.run;
    if (!state.canStop || !current || !run || current.stopRequest) return;
    const request = new AbortController();
    current.stopRequest = request;
    publish({ ...state, phase: "stopping", canStop: false, error: null, progress: undefined });
    try {
      const response = await post(`/api/mvp/runs/${encodeURIComponent(run.runId)}/stop`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessToken: run.accessToken }),
        signal: request.signal,
      });
      if (response.status === 202) {
        current.stopAccepted = true;
        return;
      }
      if (response.status === 409) return;
      throw new Error("Stop request failed");
    } catch {
      if (current === session && state.phase === "stopping" && !current.stopAccepted) {
        publish({ ...state, phase: "running", canStop: true,
          error: { message: "未收到停止回执。可再次请求停止。" } });
      }
    } finally {
      if (current.stopRequest === request) current.stopRequest = undefined;
    }
  }

  function restoreTranscripts(turns: RecoveryHistoryPage["previous"], known: Transcript[], newerCount = 0) {
    const offset = known.length - turns.length - newerCount;
    return turns.map(({ transcript, startedAt, waitMs, ref }, index): Transcript => ({
      id: known[offset + index]?.id ?? ++nextId,
      ref: isSessionRef(ref) ? ref : undefined,
      startedAt, waitMs, question: transcript.question, answer: transcript.answer,
      images: imagesFromContent(transcript.content),
      openui: transcript.openui, sources: repositorySources(transcript.evidence),
      knowledge: knowledgeCitations((transcript as { knowledge?: unknown }).knowledge),
      learning: learningCitations(transcript.learning),
    }));
  }

  function abortHistoryRestore() {
    historyRequest?.abort();
    historyRequest = undefined;
  }

  async function restoreOlder(ref: string, { previous, olderRef }: RecoveryHistoryPage, known: Transcript[]) {
    if (!recovery || !olderRef) return;
    const request = new AbortController();
    historyRequest = request;
    let restored = previous.length;
    const seen = new Set([ref]);
    try {
      while (olderRef) {
        if (seen.has(olderRef)) throw new Error("Repeated history reference");
        seen.add(olderRef);
        const response = await recovery.fetch(`/api/mvp/recovery/${encodeURIComponent(olderRef)}?history=older`, {
          cache: "no-store", signal: request.signal,
        });
        if (request !== historyRequest) return;
        if (response.status === 403) {
          accessUnavailable("此会话的访问范围已发生变化。可在新会话中继续。");
          return;
        }
        if (!response.ok) throw new Error("History request failed");
        const page = await response.json() as RecoveryHistoryPage;
        if (request !== historyRequest) return;
        if (!Array.isArray(page.previous) || !page.previous.length ||
            (page.olderRef !== undefined && typeof page.olderRef !== "string")) {
          throw new Error("Invalid history page");
        }
        prior = [...restoreTranscripts(page.previous, known, restored), ...prior];
        restored += page.previous.length;
        olderRef = page.olderRef;
        publish({ ...state, previous: prior, historyPending: Boolean(olderRef),
          historyUnavailable: !olderRef && page.previous[0].hasParent ? true : undefined });
      }
    } catch {
      if (request === historyRequest) publish({ ...state, historyPending: false, historyUnavailable: true });
    } finally {
      if (request === historyRequest) historyRequest = undefined;
    }
  }

  async function restore(ref: string, submissionUnconfirmed = false, fromSearch = false) {
    if (!recovery) return;
    accessNeedsCheck = false;
    const existingId = session?.recoveryRef === ref && state.id > 0 ? state.id : undefined;
    const known = existingId ? prior : [];
    abortHistoryRestore();
    release();
    if (fromSearch) prior = [];
    const request = new AbortController();
    const current: Session = { cursor: 0, recoveryRef: ref, request, submissionUnconfirmed };
    session = current;
    publish(existingId && !fromSearch ? { ...restoringState, id: existingId, question: state.question, previous: prior, ref } : restoringState);
    try {
      const response = await recovery.fetch(`/api/mvp/recovery/${encodeURIComponent(ref)}`, {
        cache: "no-store",
        signal: request.signal,
      });
      if (current !== session) return;
      if (response.status === 404 || response.status === 403) {
        if (response.status === 404 && recovery.onDeleted) {
          const detail = await response.json().catch(() => undefined);
          if (current !== session) return;
          if (detail?.code === "session_deleted") return recovery.onDeleted(ref);
        }
        if (current.submissionUnconfirmed && response.status === 404) {
          prior = [];
          publish({ ...state, previous: prior, knowledge: undefined, learning: undefined, answer: "", openui: null });
          disconnect(current);
          return;
        }
        accessUnavailable("本次问答已过期或无法访问。可以用草稿编辑新问题。");
        return;
      }
      if (!response.ok) throw new Error("Recovery request failed");
      const snapshot = await response.json() as RecoverySnapshot & { mode?: SessionMode };
      if (current !== session) return;
      if (!isRun(snapshot.run) || !Array.isArray(snapshot.previous) || typeof snapshot.question !== "string" ||
          (snapshot.olderRef !== undefined && typeof snapshot.olderRef !== "string") ||
          (snapshot.mode !== undefined && snapshot.mode !== "enterprise")) {
        throw new Error("Invalid recovery snapshot");
      }
      mode = snapshot.mode;
      recovery.setMode?.(mode);
      current.parent = isRun(snapshot.parent) ? snapshot.parent : undefined;
      current.images = imagesFromContent(snapshot.content);
      current.allowLarge = Array.isArray(snapshot.content);
      current.submissionUnconfirmed = false;
      // Recovery returns a suffix of the conversation. Match the visible suffix on reconnect.
      prior = restoreTranscripts(snapshot.previous, known);
      const base: QueryState = {
        ...emptyState, question: snapshot.question, id: existingId ?? ++nextId, ref, startedAt: snapshot.startedAt, waitMs: snapshot.waitMs,
        images: current.images,
        readOnly: snapshot.readOnly, retryable: !snapshot.readOnly && (!snapshot.hasParent || Boolean(current.parent)),
        historyPending: Boolean(snapshot.olderRef),
        historyUnavailable: !snapshot.olderRef && (snapshot.previous[0]?.hasParent ?? snapshot.hasParent) ? true : undefined,
        previous: prior,
      };
      const run = current.run = snapshot.run;
      if ("published" in snapshot) {
        const { answer, evidence, openui } = snapshot.published;
        publish({
          ...base, phase: "completed", answer, sources: repositorySources(evidence),
          images: imagesFromContent(snapshot.content ?? snapshot.published.content),
          openui: openui ?? null, viewUnavailable: openui === null,
          knowledge: knowledgeCitations((snapshot.published as { knowledge?: unknown }).knowledge),
          learning: learningCitations(snapshot.published.learning),
        });
        if (current === session) void restoreOlder(ref, snapshot, known);
        return;
      }

      const { events, activeWaitMs } = snapshot;
      if (!Array.isArray(events) || events[0]?.type !== "run.started" || events[0].data.runId !== run.runId ||
          !events.every((event, index) => event.id === index + 1 && typeof event.type === "string" && isRecord(event.data))) {
        throw new Error("Invalid recovery event sequence");
      }
      replaying = true;
      try {
        publish({ ...base, phase: "running", canStop: true });
        for (const event of events) applyEvent(current, event);
      } finally {
        replaying = false;
      }
      const ongoing = state.phase === "running" || state.phase === "stopping";
      publish({ ...state, waitMs: base.waitMs,
        waitStartedAt: ongoing && activeWaitMs !== null ? Date.now() - activeWaitMs : null });
      if (current === session && ongoing) watch(current);
      if (current === session) void restoreOlder(ref, snapshot, known);
    } catch {
      if (current !== session) return;
      current.run = undefined;
      disconnect(current);
    } finally {
      if (current.request === request) current.request = undefined;
    }
  }

  function checkAccess() {
    const ref = session?.recoveryRef ?? initialRef;
    if (!accessNeedsCheck || !ref) return false;
    if (state.phase === "running" || state.phase === "stopping") {
      abortHistoryRestore();
      prior = [];
      publish({ ...state, previous: prior, historyPending: false, progress: undefined });
      return true;
    }
    if (!session?.request || !session.submissionUnconfirmed) void restore(ref, false, true);
    return true;
  }

  function start(input: string, parent?: Run, keepDraft = false, recoveryRef = recovery?.newRef(), images?: QueryImage[], allowLarge = false) {
    const options = recovery?.draftOptions?.();
    const body = JSON.stringify({ question: input, ...(images?.length ? { images } : {}), ...(allowLarge ? { allowLarge: true } : {}), parent, recoveryRef, mode,
      pinned: recoveryRef && options?.pinned, fork: parent && options?.fork });
    if (keepDraft && new TextEncoder().encode(body).byteLength > (images?.length || allowLarge ? attachmentRequestBytes : maxRequestBytes)) {
      publish({ ...state, error: submissionFailure(413, Boolean(parent)) });
      return false;
    }
    release();
    const restoreEntry = recovery?.begin(recoveryRef, keepDraft);
    const current: Session = { cursor: 0, parent, recoveryRef, images, allowLarge };
    session = current;
    const startedAt = Date.now();
    publish({
      ...emptyState, phase: "running", question: input, startedAt, waitStartedAt: startedAt, id: ++nextId,
      images,
      previous: prior, ref: recoveryRef, historyPending: Boolean(historyRequest),
      historyUnavailable: prior.length ? state.historyUnavailable : undefined,
    });
    if (current === session) void send(current, body, restoreEntry);
    return true;
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit(text: string, intent?: SubmitIntent, images?: QueryImage[], allowLarge = false) {
      const input = text.trim();
      if (!input || state.readOnly) return;
      if (intent === "revision") {
        if (canReviseTurn(state.phase) && session && state.question && state.retryable !== false && !state.error?.parentUnavailable) {
          const ref = session.retryAdmission && input === state.question ? session.recoveryRef : undefined;
          return start(input, session.parent, true, ref, images, allowLarge);
        }
        return;
      }
      if (intent === "followup") {
        if (state.phase !== "completed" || !session?.run) return;
        const { id, ref, question, answer, sources, knowledge, learning, startedAt, openui, waitMs, viewUnavailable, images: priorImages } = state;
        prior = [...prior, { id, ref, question, answer, sources, knowledge, learning, startedAt,
          images: priorImages, openui: viewUnavailable ? null : openui ?? undefined, waitMs }];
        return start(input, session.run, false, undefined, images, allowLarge);
      }
      if (state.phase === "running" || state.phase === "stopping" || state.phase === "restoring" || state.phase === "disconnected") return;
      abortHistoryRestore();
      prior = [];
      return start(input, undefined, false, undefined, images, allowLarge);
    },
    retry(id = state.id) {
      if ((state.phase !== "completed" && !canReviseTurn(state.phase)) || !session ||
          id !== state.id || !state.question || state.readOnly || state.retryable === false || state.error?.parentUnavailable) return;
      return start(state.question, session.parent, true, session.retryAdmission ? session.recoveryRef : undefined, session.images, session.allowLarge);
    },
    stop,
    reconnect() {
      const current = session;
      if (!current || state.phase !== "disconnected" || current.request) return;
      if (current.recoveryRef) {
        void restore(current.recoveryRef, current.submissionUnconfirmed);
        return;
      }
      if (!current.run) return;
      publish({ ...state, phase: current.stopAccepted ? "stopping" : "running",
        canStop: !current.stopAccepted, error: null, waitStartedAt: Date.now() });
      if (current === session) watch(current);
    },
    restore() {
      if (checkAccess()) return;
      if (initialRef && state.phase === "restoring" && !session?.request) void restore(initialRef);
    },
    recheckKnowledgeAccess(active: boolean) {
      if (state.phase === "idle" || !session?.recoveryRef && !initialRef) return;
      accessNeedsCheck = true;
      if (active || state.phase === "running" || state.phase === "stopping") checkAccess();
    },
    restoreSearchMatch(ref: string) {
      // A live stream owns its submission. The search result is already
      // authorized and can locate a published ancestor without reconnecting.
      if (session?.recoveryRef === ref &&
          (state.phase === "running" || state.phase === "stopping" || session.request)) return;
      void restore(ref, false, true);
    },
    suspend() {
      abortHistoryRestore();
      release();
      if (state.progress) publish({ ...state, progress: undefined });
    },
    reset() {
      abortHistoryRestore();
      release();
      recovery?.begin(undefined, false);
      prior = [];
      accessNeedsCheck = false;
      publish(emptyState);
    },
  };
}

function repositorySources(evidence: unknown): RepositorySource[] {
  if (!Array.isArray(evidence)) return [];
  const sources: RepositorySource[] = [];
  for (const record of evidence) {
    if (!isRecord(record) || record.source !== "repository" || typeof record.ref !== "string") continue;
    const match = /^repository\/(.+)#(L\d+-L\d+)$/.exec(record.ref);
    if (match) sources.push({ path: match[1], ranges: [match[2]] });
  }
  return groupSources(sources);
}

export function knowledgeCitations(value: unknown): KnowledgeCitation[] | undefined {
  if (!Array.isArray(value)) return;
  const citations = new Map<string, KnowledgeCitation>();
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { id, version, title, scope, action } = item;
    if (typeof id !== "string" || !id || typeof title !== "string" || !title ||
        typeof version !== "number" || !Number.isSafeInteger(version) || version < 1 ||
        (scope !== "personal" && scope !== "enterprise") ||
        (action !== "read" && action !== "create" && action !== "revise" && action !== "withdraw" && action !== "rollback")) continue;
    const key = JSON.stringify([id, version]);
    if (!citations.has(key) || action !== "read") citations.set(key, { id, version, title, scope, action });
  }
  return citations.size ? [...citations.values()] : undefined;
}

export function learningCitations(value: unknown): LearningCitation[] | undefined {
  if (!Array.isArray(value)) return;
  const citations = new Map<string, LearningCitation>();
  for (const item of value) {
    if (!isRecord(item) || !isSessionRef(item.id) || typeof item.topic !== "string" || !item.topic.trim()) continue;
    if (!citations.has(item.id)) citations.set(item.id, { id: item.id, topic: item.topic });
  }
  return citations.size ? [...citations.values()] : undefined;
}

function groupSources(sources: RepositorySource[]): RepositorySource[] {
  const files = new Map<string, Set<string>>();
  for (const { path, ranges } of sources) {
    const file = files.get(path) ?? new Set<string>();
    ranges.forEach((range) => file.add(range));
    files.set(path, file);
  }
  return Array.from(files, ([path, ranges]) => ({ path, ranges: [...ranges] }));
}

function submissionFailure(status: number, followup: boolean): QueryError {
  if (status === 413) return { message: "问题过长。请缩短问题后再发送。", primaryAction: "edit" };
  if (followup) {
    if (status === 404) return { message: "上一轮问答已过期，无法继续追问。可在新会话中编辑问题。", primaryAction: "edit", parentUnavailable: true };
    if (status === 403) return { message: "无法访问上一轮问答。可在新会话中编辑问题。", primaryAction: "edit", parentUnavailable: true };
    if (status === 409) return { message: "上一轮问答尚未完成，暂时无法追问。可重试本题。", primaryAction: "retry" };
    if (status === 400) return { message: "无法使用上一轮问答继续查询。可在新会话中编辑问题。", primaryAction: "edit", parentUnavailable: true };
  }
  return { message: "提交查询失败。请重试原问题。", primaryAction: "retry" };
}

function queryFailure(code: unknown): QueryError {
  const retry = (message: string): QueryError => ({ message, primaryAction: "retry" });
  switch (code) {
    case "interrupted": return retry("本轮问答因服务中断而结束。可重试原问题。");
    case "not_admitted": return retry("上次提交未受理。可重试原问题。");
    case "sql_invalid": return retry("这次未能生成可执行的查询。");
    case "dbx_query_failed": return retry("查询数据时出错，未能取得结果。");
    case "validation_failed": return retry("查询结果未通过核对，无法提供答案。");
    case "model_response_failed": return retry("分析服务未能给出答复，可以重试。");
    case "model_rate_limited": return retry("模型服务返回 429。请检查可用额度，或等待限流解除后重试。");
    case "model_request_too_large": return { message: "请求超过模型的输入容量。请缩小资料范围或开启新会话。", primaryAction: "edit" };
    case "model_output_limit": return { message: "回答超过长度上限。请缩小范围，或把问题分成几步。", primaryAction: "edit" };
    case "knowledge_conflict": return { message: "知识条目已有新版本。请在知识工作区核对后再继续。", primaryAction: "edit" };
    case "evidence_insufficient": return { message: "查阅的资料不足，无法核实结果。请编辑问题或重试。", primaryAction: "edit" };
    case "presentation_failed": return retry("数据通过校验，结果视图生成失败。请重试原问题。");
    default: return retry("本轮问答未完成。请重试原问题。");
  }
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRun(value: unknown): value is Run {
  return isRecord(value) && Boolean(nonEmptyText(value.runId) && nonEmptyText(value.accessToken));
}

function parseProgressLines(raw: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && Array.isArray(value.lines) && value.lines.every((line) => typeof line === "string")) {
      return value.lines.filter((line) => line.trim());
    }
  } catch {
    return undefined;
  }
}

function parseEvent(raw: string): MvpEvent | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (isRecord(value) && typeof value.id === "number" && Number.isSafeInteger(value.id) && value.id > 0 &&
      typeof value.type === "string" && isRecord(value.data)) {
      return { id: value.id, type: value.type, data: value.data };
    }
  } catch {
    return undefined;
  }
}
