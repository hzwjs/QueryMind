import { useEffect, useRef, useState } from "react";
import { BookOpen, CornerDownLeft, MessageSquare, Pin, PinOff, Search, SquarePen, Trash2 } from "lucide-react";
import { examples } from "./Composer.tsx";
import { Dialog } from "./Dialog.tsx";
import { sessionTitle, type Session, type useQuery } from "./useQuery.ts";

type ListProps = { sessions: Session[]; select: (session: Session) => void };
type SessionActions = {
  setPinned: (session: Session, pinned: boolean) => Promise<void>;
  deleteSession: (session: Session) => void;
};

const timeFormat = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" });
const labels = {
  idle: "草稿", running: "回答中", stopping: "正在停止", restoring: "恢复中",
  failed: "失败", stopped: "已停止", stop_unconfirmed: "停止未确认", disconnected: "待连接", completed: "",
};

export function SessionNav({ sessions, active, select, create, search, openKnowledge, directoryUnavailable, refreshDirectory,
  setPinned, deleteSession }: ListProps & SessionActions & {
  active: Session; create: () => void; search: () => void;
  openKnowledge?: () => void;
  directoryUnavailable?: boolean; refreshDirectory?: () => void;
}) {
  return <nav aria-label="会话" className="sessions">
    <button className="nav-action" onClick={create}><SquarePen aria-hidden />新建会话</button>
    <button className="nav-action" onClick={search} aria-haspopup="dialog" aria-keyshortcuts="Meta+k Control+k">
      <Search aria-hidden />搜索会话<kbd>{/Mac/.test(navigator.platform) ? "⌘ K" : "Ctrl K"}</kbd>
    </button>
    {openKnowledge && <button className="nav-action" onClick={openKnowledge} aria-haspopup="dialog">
      <BookOpen aria-hidden />知识工作区
    </button>}
    <h2>会话</h2>
    <ul className="session-list">
      {sessions.map((session) => <SessionRow key={session.id} session={session} current={session === active}
        select={select} setPinned={setPinned} deleteSession={deleteSession} />)}
    </ul>
    {directoryUnavailable ? <button className="text-action no-sessions" onClick={refreshDirectory}>重新加载会话</button>
      : !sessions.length && <p className="no-sessions">发送问题后可在这里切换会话。</p>}
  </nav>;
}

function SessionRow({ session, current, select, setPinned, deleteSession }: SessionActions & {
  session: Session; current: boolean; select: ListProps["select"];
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const { startedAt, phase, readOnly, canStop } = session.controller.getSnapshot();
  const { ref, fork, pinned, mode } = session.storage.current;
  const metadata = ref === session.directory?.ref ? session.directory : undefined;
  const time = startedAt ?? metadata?.startedAt;
  const label = readOnly || (phase === "restoring" && metadata?.readOnly) ? "只读"
    : fork ? "分支草稿" : phase === "restoring" && !current && metadata ? "" : labels[phase];
  const title = sessionTitle(session);
  const pinLabel = pinned ? "取消置顶" : "置顶会话";
  const running = !fork && (phase === "running" || phase === "stopping");

  async function togglePin() {
    setSaving(true);
    setError(undefined);
    try {
      await setPinned(session, !pinned);
    } catch (error) {
      setError(error instanceof Error ? error.message : "置顶状态保存失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  return <li>
    <div className="session-row">
      <button className="session-open" aria-current={current ? "true" : undefined} title={title} onClick={() => select(session)}>
        {pinned && <Pin className="session-pin" aria-label="已置顶" />}
        <span className="session-title">{title !== "企业知识会话" && (metadata?.mode === "enterprise" || mode === "enterprise") ?
          <><span className="session-enterprise-label">企业 · </span>{title}</> : title}</span>
        {label ? <span className={`session-state ${phase}`}>{label}</span>
          : time !== undefined && <time dateTime={new Date(time).toISOString()}>{timeFormat.format(time)}</time>}
      </button>
      <div className="session-actions" aria-busy={saving}>
        <button className="icon-button" aria-label={`${pinLabel}「${title}」`} title={pinLabel}
          disabled={saving || (running && !canStop)} onClick={togglePin}>
          {pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
        </button>
        <button className="icon-button session-delete" aria-label={`删除会话「${title}」`} title="删除会话"
          aria-haspopup="dialog" disabled={saving || running} onClick={() => deleteSession(session)}>
          <Trash2 aria-hidden />
        </button>
      </div>
    </div>
    {error && <p className="session-error" role="alert">{error}</p>}
  </li>;
}

export function DeleteSessionDialog({ session, onClose, onDelete }: {
  session: Session; onClose: () => void; onDelete: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const { ref, fork } = session.storage.current;
  async function confirm() {
    setBusy(true);
    setError(undefined);
    try {
      await onDelete();
      onClose();
    } catch (error) {
      setBusy(false);
      setError(error instanceof Error ? error.message : "删除失败，请重试。");
    }
  }
  return <Dialog title="删除会话？" className="session-confirm" onClose={() => { if (!busy) onClose(); }}>
    <p className="session-confirm-title">{sessionTitle(session)}</p>
    <p>{fork ? "删除此分支草稿，保留原会话。" : !ref ? "删除后无法恢复此草稿。"
      : "本会话和草稿将从历史中移除，依赖其独有内容的学习任务会失去访问权限。其他分支和已发布的知识保留。"}</p>
    {error && <p className="session-error" role="alert">{error}</p>}
    <div className="buttons">
      <button className="text-action" data-initial-focus disabled={busy} onClick={onClose}>取消</button>
      <button className="primary" disabled={busy} onClick={confirm}>{busy ? "删除中…" : "确认删除"}</button>
    </div>
  </Dialog>;
}

type SearchResult = Awaited<ReturnType<ReturnType<typeof useQuery>["searchSessions"]>>;

export function SessionSearch({ sessions, select, searchSessions, openSearchMatch, onClose, onExample }: ListProps &
  Pick<ReturnType<typeof useQuery>, "searchSessions" | "openSearchMatch"> & {
  onClose: () => void; onExample: (text: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const composition = useRef(false);
  const activeRequest = useRef<AbortController>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<SearchResult | "failed">();
  const term = query.trim();
  const foldedTerm = term.toLocaleLowerCase();
  const filter = (text: string) => text.toLocaleLowerCase().includes(foldedTerm);
  useEffect(() => {
    if (!term || composing) return;
    const request = new AbortController();
    activeRequest.current = request;
    const timer = setTimeout(async () => {
      if (request.signal.aborted) return;
      try {
        const next = await searchSessions(term, request.signal);
        if (!request.signal.aborted) setResult(next);
      } catch {
        if (!request.signal.aborted) setResult("failed");
      }
    }, 160);
    return () => {
      clearTimeout(timer);
      request.abort();
      if (activeRequest.current === request) activeRequest.current = undefined;
    };
  }, [term, composing, attempt, searchSessions]);

  function clearSearchResult() {
    activeRequest.current?.abort();
    setResult(undefined);
  }

  function changeQuery(text: string) {
    if (text.trim() !== term) clearSearchResult();
    setQuery(text);
  }

  const remote = term && !composing && result !== "failed" ? result : undefined;
  const pending = Boolean(term) && !composing && result === undefined;
  const local = sessions.flatMap((session) => {
    if (!term) return [{ session, label: sessionTitle(session) }];
    // Drafts belong to the current tab. A saved conversation must match
    // through the server, even if its answer was loaded by an earlier view.
    const draft = session.storage.current.draft;
    if (draft.text && filter(draft.text)) return [{ session, label: draft.text }];
    if (session.storage.current.ref) return [];
    const state = session.controller.getSnapshot();
    const label = sessionTitle(session);
    return filter(label) || [state, ...state.previous].some((turn) =>
      filter(turn.question) || filter(turn.answer)) ? [{ session, label }] : [];
  });
  const matches = remote?.matches ?? [];
  const prompts = examples.filter(({ title, text }) => filter(text) || filter(title));
  const status = composing ? undefined
    : pending ? "正在搜索历史会话…"
    : term && result === "failed" ? "历史会话暂时无法搜索，请重试。"
    : remote?.complete === false ? "部分历史问答无法读取。"
    : !matches.length && !local.length && !prompts.length ? "没有匹配的会话或示例" : undefined;

  return <Dialog title="搜索会话" onClose={onClose} className="history">
    <div className="search">
      <Search aria-hidden />
      <input type="search" autoComplete="off" aria-label="搜索会话" placeholder="搜索问题、回答和示例" value={query} data-initial-focus
        onChange={(event) => changeQuery(event.target.value)}
        onCompositionStart={() => { composition.current = true; setComposing(true); clearSearchResult(); }}
        onCompositionEnd={(event) => {
          composition.current = false;
          changeQuery(event.currentTarget.value);
          setComposing(false);
        }}
        onKeyDown={(event) => {
          if (composition.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          const first = event.currentTarget.closest("dialog")?.querySelector<HTMLButtonElement>("li button");
          if (event.key === "Enter" && !pending && (!term || matches.length || local.length)) first?.click();
          if (event.key === "ArrowDown") {
            event.preventDefault();
            first?.focus();
          }
        }} />
    </div>
    <ul className="history-list" aria-busy={pending} onKeyDown={(event) => {
      if (!(event.target instanceof HTMLButtonElement) || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
      event.preventDefault();
      const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
      const index = buttons.indexOf(event.target);
      const next = index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) event.currentTarget.closest("dialog")?.querySelector("input")?.focus();
      else buttons[next]?.focus();
    }}>
      {matches.length > 0 && <li className="group-label">会话</li>}
      {matches.map((match) => <li key={`${match.ref}/${match.matchedRef}/${match.kind}`}>
        <button onClick={() => openSearchMatch(match)}>
          {match.pinned ? <Pin aria-label="已置顶" /> : <MessageSquare aria-hidden />}
          <span className="session-match">
            <strong>{match.title}</strong>
            <small>{match.kind === "user" ? "提问" : "回答"} · {match.excerpt}</small>
          </span>
          <CornerDownLeft aria-hidden />
        </button>
      </li>)}
      {local.length > 0 && <li className="group-label">{term ? "本页草稿和会话" : "最近会话"}</li>}
      {local.map(({ session, label }) => <li key={session.id}>
        <button onClick={() => select(session)}>
          {session.storage.current.pinned ? <Pin aria-label="已置顶" /> : <MessageSquare aria-hidden />}
          <span>{label}</span><CornerDownLeft aria-hidden />
        </button>
      </li>)}
      {prompts.length > 0 && <li className="group-label">问题示例</li>}
      {prompts.map(({ icon: Icon, text }) => <li key={text}>
        <button onClick={() => onExample(text)}><Icon aria-hidden /><span>{text}</span><CornerDownLeft aria-hidden /></button>
      </li>)}
    </ul>
    {status && <div className="empty-history">
      <p role="status">{status}</p>
      {result === "failed" && term && <button className="text-action" onClick={() => {
        clearSearchResult();
        setAttempt((previous) => previous + 1);
      }}>重试搜索</button>}
    </div>}
    <div className="key-guide"><span>↑ ↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span></div>
  </Dialog>;
}
