import { useEffect, useState, useSyncExternalStore } from "react";
import { createQueryController, type QueryState } from "./queryState.ts";
import { createTabRecovery, isSessionRef, type ReadingPosition, type SessionMode } from "./queryRecovery.ts";

export type { QueryState };
type Tab = ReturnType<typeof createTabRecovery>["active"];
type DirectoryEntry = { ref: string; title: string; startedAt: number; readOnly: boolean; mode?: SessionMode; pinned?: true };
export type SessionSearchMatch = DirectoryEntry & {
  matchedRef: string;
  kind: "user" | "assistant";
  excerpt: string;
};
type SessionSearchResult = { matches: SessionSearchMatch[]; complete: boolean };
type Transport = Pick<Parameters<typeof createQueryController>[0], "post" | "openEvents"> & { fetch: typeof fetch };
const browser: Transport = {
  post: (input, init) => fetch(input, init),
  openEvents: (url) => new EventSource(url),
  fetch: (input, init) => fetch(input, init),
};

// Each conversation owns its stream and parent chain. Selecting another one
// changes the visible editor without closing connections or replaying queries.
export function createSessionList(transport: Transport = browser) {
  const tab = createTabRecovery();
  const listeners = new Set<() => void>();
  let nextId = 0;
  let directoryRequest: { controller: AbortController; changed: Set<string> } | undefined;
  let directoryUnavailable = false;
  function connect(storage: Tab, directory?: DirectoryEntry) {
    const controller = createQueryController({
      post: transport.post, openEvents: transport.openEvents,
      recovery: {
        ...storage, fetch: transport.fetch,
        draftOptions: () => {
          const { fork, ref, pinned } = storage.current;
          return { fork, pinned: fork || !ref ? pinned : undefined };
        },
        onDeleted: (ref) => discard([ref]),
      },
    });
    controller.subscribe(publish);
    const position: ReadingPosition = { ...storage.current.position };
    return { id: ++nextId, storage, controller, position, directory, forked: storage.current.fork === true };
  }
  const sessions = tab.sessions.map((storage) => connect(storage));
  let active = sessions[0];
  let snapshot = { active, sessions: [...sessions], directoryUnavailable };

  function publish() {
    snapshot = { active, sessions: [...sessions], directoryUnavailable };
    listeners.forEach((listener) => listener());
  }

  function select(session: typeof active) {
    if (active === session || !sessions.includes(session)) return;
    active.storage.savePosition(active.position);
    active = session;
    tab.select(active.storage);
    active.controller.restore();
    publish();
  }

  function openSearchMatch(match: SessionSearchMatch) {
    const { ref, title, startedAt, readOnly, mode, pinned } = match;
    let session = sessions.find(({ storage }) => storage.current.ref === ref && !storage.current.fork);
    if (!session) {
      session = connect(tab.add({ ref, mode, pinned }), { ref, title, startedAt, readOnly, mode, pinned });
      sessions.push(session);
    }
    session.controller.restoreSearchMatch(ref);
    select(session);
  }

  async function searchSessions(query: string, signal: AbortSignal): Promise<SessionSearchResult> {
    const response = await transport.fetch("/api/mvp/sessions/search", {
      method: "POST", credentials: "same-origin", cache: "no-store", signal,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    });
    signal.throwIfAborted();
    if (!response.ok) throw new Error("Session search failed");
    const value: { matches?: unknown; complete?: unknown } | null = await response.json();
    signal.throwIfAborted();
    if (!Array.isArray(value?.matches) || !value.matches.every(isSearchMatch) || typeof value.complete !== "boolean") {
      throw new Error("Invalid session search result");
    }
    return { matches: value.matches, complete: value.complete };
  }

  async function refreshDirectory() {
    if (directoryRequest) return;
    // A directory requested before a mutation can still arrive after it.
    const request = { controller: new AbortController(), changed: new Set<string>() };
    directoryRequest = request;
    const known = new Map(sessions.filter(({ storage }) => !storage.current.fork)
      .map((session) => [session.storage.current.ref, session]));
    try {
      const response = await transport.fetch("/api/mvp/sessions", { cache: "no-store", signal: request.controller.signal });
      if (!response.ok) throw new Error("Directory request failed");
      const value: { sessions?: unknown } | null = await response.json();
      if (directoryRequest !== request) return;
      if (!Array.isArray(value?.sessions)) throw new Error("Invalid directory");
      for (const session of sessions) {
        if (!session.storage.current.fork) known.set(session.storage.current.ref, session);
      }
      for (const entry of value.sessions) {
        if (!isDirectoryEntry(entry) || request.changed.has(entry.ref)) continue;
        const existing = known.get(entry.ref);
        if (existing) {
          if (existing.storage.current.ref === entry.ref) {
            existing.directory = entry;
            existing.storage.setPinned(Boolean(entry.pinned));
          }
          continue;
        }
        const { ref, mode, pinned } = entry;
        const session = connect(tab.add({ ref, mode, pinned }), entry);
        sessions.push(session);
        known.set(entry.ref, session);
      }
      directoryUnavailable = false;
      publish();
    } catch {
      if (directoryRequest !== request) return;
      directoryUnavailable = true;
      publish();
    } finally {
      if (directoryRequest === request) directoryRequest = undefined;
    }
  }

  function blankSession() {
    const blank = sessions.find((item) => !item.storage.current.mode && !item.storage.current.pinned &&
      item.controller.getSnapshot().phase === "idle" && !item.storage.current.draft.text && !item.storage.current.draft.original?.text);
    if (blank) return blank;
    const session = connect(tab.add());
    sessions.unshift(session);
    return session;
  }

  function discard(refs: string[], target?: typeof active) {
    const removed = new Set(refs);
    for (const ref of removed) directoryRequest?.changed.add(ref);
    if (target?.storage.current.ref && !target.storage.current.fork) directoryRequest?.changed.add(target.storage.current.ref);
    for (const session of [...sessions]) {
      const { ref, draft, mode, pinned } = session.storage.current;
      if (session !== target && (!ref || !removed.has(ref))) continue;
      session.controller.suspend();
      const index = sessions.indexOf(session);
      // Preserve unsent text in a separate fork whose parent was removed.
      const replacement = session !== target && (draft.text || draft.original?.text)
        ? connect(tab.add({ draft, mode, pinned })) : undefined;
      if (replacement) sessions[index] = replacement;
      else sessions.splice(index, 1);
      if (active === session) active = replacement ?? blankSession();
      tab.remove(session.storage, active.storage);
    }
    publish();
  }

  async function changeSession(ref: string, pinned?: boolean) {
    const response = await transport.fetch(`/api/mvp/sessions/${ref}`, {
      credentials: "same-origin", cache: "no-store",
      ...(pinned === undefined ? { method: "DELETE" } : {
        method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ pinned }),
      }),
    }).catch(() => { throw new Error("无法连接会话服务，请重试。"); });
    const value: { code?: string; ok?: boolean; removedRefs?: unknown } | undefined = await response.json().catch(() => undefined);
    if (pinned === undefined && response.status === 404 && value?.code === "session_deleted") return { removedRefs: [ref] };
    if (response.status === 409) throw new Error(value?.code === "session_stale"
      ? "会话有新消息，请刷新页面后重试。" : "请等回答结束或停止成功后删除。");
    if (!response.ok) throw new Error("会话操作失败，请重试。");
    return value;
  }

  async function setPinned(session: typeof active, pinned: boolean) {
    const { ref, fork } = session.storage.current;
    if (!sessions.includes(session)) return;
    if (ref && !fork) {
      const result = await changeSession(ref, pinned);
      if (result?.ok !== true) throw new Error("置顶状态保存失败，请重试。");
      directoryRequest?.changed.add(ref);
    }
    session.storage.setPinned(pinned);
    publish();
  }

  async function deleteSession(session: typeof active) {
    if (!sessions.includes(session)) return;
    const { ref, fork } = session.storage.current;
    if (!ref || fork) return discard([], session);
    const result = await changeSession(ref);
    if (!Array.isArray(result?.removedRefs) || !result.removedRefs.every(isSessionRef)) {
      throw new Error("未能确认删除结果，请刷新页面。");
    }
    discard(result.removedRefs, session);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    select,
    setPinned,
    deleteSession,
    openSearchMatch,
    searchSessions,
    recheckKnowledgeAccess() {
      for (const session of sessions) session.controller.recheckKnowledgeAccess(session === active);
    },
    create(text = "") {
      const session = blankSession();
      if (text) session.storage.saveDraft({ text, fresh: false });
      if (session === active) publish();
      select(session);
    },
    createEnterprise() {
      const session = connect(tab.add({ mode: "enterprise" }));
      sessions.unshift(session);
      select(session);
    },
    fork(ref: string) {
      const mode = active.storage.current.mode;
      const draft = sessions.find(({ storage }) =>
        storage.current.fork && storage.current.ref === ref && storage.current.mode === mode);
      if (draft) return select(draft);
      const session = connect(tab.add({ ref, fork: true, mode }));
      sessions.unshift(session);
      select(session);
    },
    refreshDirectory,
    restore() {
      void refreshDirectory();
      active.controller.restore();
    },
    savePosition() { active.storage.savePosition(active.position); },
    suspend() {
      directoryRequest?.controller.abort();
      directoryRequest = undefined;
      sessions.forEach(({ controller }) => controller.suspend());
    },
  };
}

export type Session = ReturnType<ReturnType<typeof createSessionList>["getSnapshot"]>["active"];

export function visibleSessions(sessions: Session[], active: Session) {
  const time = (item: Session) => item.controller.getSnapshot().startedAt ?? item.directory?.startedAt ?? Infinity;
  return sessions.filter((item) => item.storage.current.pinned || item.storage.current.mode === "enterprise" ||
    item.controller.getSnapshot().phase !== "idle" || (item !== active && item.storage.current.draft.text.trim()))
    .sort((a, b) => Number(!!b.storage.current.pinned) - Number(!!a.storage.current.pinned) || time(b) - time(a));
}

function isDirectoryEntry(value: unknown): value is DirectoryEntry {
  if (typeof value !== "object" || value === null) return false;
  const { ref, title, startedAt, readOnly, mode, pinned } = value as Partial<DirectoryEntry>;
  return isSessionRef(ref) && typeof title === "string" && typeof startedAt === "number" &&
    Number.isFinite(new Date(startedAt).getTime()) && typeof readOnly === "boolean" && (mode === undefined || mode === "enterprise") &&
    (pinned === undefined || pinned === true);
}

function isSearchMatch(value: unknown): value is SessionSearchMatch {
  if (!isDirectoryEntry(value)) return false;
  const { matchedRef, kind, excerpt } = value as Partial<SessionSearchMatch>;
  return isSessionRef(matchedRef) && (kind === "user" || kind === "assistant") && typeof excerpt === "string";
}

export function sessionTitle({ controller, storage, directory, forked }: Session) {
  const state = controller.getSnapshot();
  if (storage.current.ref === directory?.ref && directory?.title.trim()) return directory.title;
  const question = forked ? state.question : state.previous[0]?.question || state.question;
  if (question) return question;
  if (state.phase === "restoring") return "恢复会话中…";
  if (state.phase === "disconnected") return "等待重新连接";
  if (state.phase === "failed") return "会话无法恢复";
  return storage.current.draft.text.trim() || (storage.current.mode === "enterprise" ? "企业知识会话" : "新会话");
}

export function useQuery() {
  const [list] = useState(() => createSessionList());
  const snapshot = useSyncExternalStore(list.subscribe, list.getSnapshot);
  useEffect(() => {
    list.restore();
    window.addEventListener("pagehide", list.savePosition);
    return () => {
      window.removeEventListener("pagehide", list.savePosition);
      list.suspend();
    };
  }, [list]);
  return {
    ...snapshot, select: list.select, create: list.create, createEnterprise: list.createEnterprise,
    setPinned: list.setPinned, deleteSession: list.deleteSession,
    fork: list.fork, refreshDirectory: list.refreshDirectory,
    openSearchMatch: list.openSearchMatch, searchSessions: list.searchSessions,
    recheckKnowledgeAccess: list.recheckKnowledgeAccess,
  };
}
