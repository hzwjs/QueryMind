import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Moon, PanelLeftClose, PanelLeftOpen, SquarePen, Sun } from "lucide-react";
import { sessionTitle, visibleSessions, type QueryState, type Session, type useQuery } from "./useQuery.ts";
import { Composer, Examples, type ComposerMode } from "./Composer.tsx";
import { Conversation, type HistoryLocation } from "./Conversation.tsx";
import { Dialog } from "./Dialog.tsx";
import { DeleteSessionDialog, SessionNav, SessionSearch } from "./SessionNav.tsx";
import { Landscape, Signal } from "./Landscape.tsx";
import { blankDraft, type Draft, type DraftText } from "./queryRecovery.ts";
import { canReviseTurn } from "./queryState.ts";
import { KnowledgeWorkspace, type KnowledgeTarget } from "./KnowledgeWorkspace.tsx";
import { attachmentQuestion, imagePayload, readAttachments, type ComposerAttachment } from "./input.ts";

function useTheme() {
  const [dark, setDark] = useState(() => {
    const chosen = document.documentElement.dataset.theme;
    return chosen ? chosen === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => { if (!document.documentElement.dataset.theme) setDark(media.matches); };
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);
  function toggleTheme() {
    const mode = dark ? "light" : "dark";
    document.documentElement.dataset.theme = mode;
    setDark(!dark);
    try { localStorage.setItem("querymind.theme", mode); } catch { /* private browsing */ }
  }
  return { dark, toggleTheme };
}

const tabLabels = {
  idle: "", restoring: "恢复问答", running: "回答中", stopping: "正在停止", completed: "问答完成",
  failed: "问答失败", stopped: "已停止", stop_unconfirmed: "停止未确认", disconnected: "连接中断",
};
const draftHints: Partial<Record<QueryState["phase"], string>> = {
  restoring: "问答恢复后可发送", running: "本轮回答后可发送", stopping: "可以保留草稿",
  disconnected: "连接恢复并收到回答后可发送", failed: "重试成功后可发送",
  stopped: "重试成功后可发送", stop_unconfirmed: "重试成功后可发送",
};

// Programmatic replacements do not enter the browser's undo history.
function replaceDraft(current: Draft, next: DraftText): Draft {
  const same = (previous: DraftText) => next.text === previous.text && next.fresh === previous.fresh && next.revision === previous.revision;
  if (same(current)) return current;
  const { original: old, ...currentText } = current;
  const original = old ?? currentText;
  return { ...next, original: same(original) ? undefined : original };
}

function keepFollowupDraft(current: Draft): Draft {
  if (!current.fresh) return current;
  return current.original?.fresh === false ? current.original : blankDraft;
}

type WorkspaceProps = ReturnType<typeof useQuery>;

export function Workspace({ active, sessions, create, createEnterprise, select, fork, directoryUnavailable, refreshDirectory,
  searchSessions, openSearchMatch, recheckKnowledgeAccess, setPinned, deleteSession }: WorkspaceProps) {
  const { dark, toggleTheme } = useTheme();
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Session>();
  const [search, setSearch] = useState(false);
  const [knowledge, setKnowledge] = useState<{ target?: KnowledgeTarget; learningId?: string }>();
  const [historyLocation, setHistoryLocation] = useState<HistoryLocation>();
  const [jumpTarget, setJumpTarget] = useState<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(() => matchMedia("(max-width: 920px)").matches);
  const state = active.controller.getSnapshot();
  const home = state.phase === "idle";
  const enterprise = active.storage.current.mode === "enterprise";
  const themeLabel = dark ? "切换到浅色模式" : "切换到深色模式";
  const visible = visibleSessions(sessions, active);

  useEffect(() => {
    const media = matchMedia("(max-width: 920px)");
    const resize = () => { setCompact(media.matches); setDrawer(false); };
    media.addEventListener("change", resize);
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || document.querySelector("dialog[open]:not(.session-drawer)")) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setDrawer(false);
        setSearch(true);
      } else if (!drawer && event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey &&
        !(event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        document.getElementById("query-input")?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      media.removeEventListener("change", resize);
    };
  }, [drawer]);

  const choose: WorkspaceProps["select"] = (session) => {
    setDrawer(false);
    setSearch(false);
    setKnowledge(undefined);
    setHistoryLocation(undefined);
    select(session);
  };
  const chooseMatch: WorkspaceProps["openSearchMatch"] = (match) => {
    setSearch(false);
    setHistoryLocation({ ref: match.matchedRef, kind: match.kind });
    openSearchMatch(match);
  };
  function newSession() {
    setDrawer(false);
    setHistoryLocation(undefined);
    create();
    requestAnimationFrame(() => document.getElementById("query-input")?.focus());
  }
  function openKnowledge(target?: KnowledgeTarget) {
    setDrawer(false);
    setSearch(false);
    setKnowledge({ target });
  }
  function openLearning(learningId: string) {
    setDrawer(false);
    setSearch(false);
    setKnowledge({ learningId });
  }
  function newEnterpriseSession() {
    setDrawer(false);
    setSearch(false);
    setKnowledge(undefined);
    setHistoryLocation(undefined);
    createEnterprise();
    requestAnimationFrame(() => document.getElementById("query-input")?.focus());
  }
  const nav = <SessionNav sessions={visible} active={active} select={choose} create={newSession}
    setPinned={setPinned} deleteSession={setDeleteTarget}
    directoryUnavailable={directoryUnavailable} refreshDirectory={refreshDirectory}
    search={() => { setDrawer(false); setSearch(true); }} openKnowledge={() => openKnowledge()} />;
  const brand = <div className="brand"><img src="/querymind.svg" alt="" />QueryMind</div>;
  const title = home ? "新会话" : `${active.storage.current.fork ? "分支 · " : ""}${sessionTitle(active)}`;

  return <div className={`workspace ${dark ? "dark" : ""} ${home ? "home" : "active"}`}
    onClickCapture={(event) => {
      // WebKit doesn't focus a clicked button. Give native dialogs a focus return target.
      (event.target as Element).closest<HTMLButtonElement>('button[aria-haspopup="dialog"]')?.focus({ preventScroll: true });
    }}>
    {compact ? drawer && <Dialog className="session-drawer" title="QueryMind" onClose={() => setDrawer(false)}>{nav}</Dialog>
      : !collapsed && <aside className="sidebar">
        <div className="sidebar-head">{brand}
          <button className="icon-button" onClick={() => setCollapsed(true)} aria-label="收起侧栏" title="收起侧栏">
            <PanelLeftClose aria-hidden />
          </button>
        </div>
        {nav}
      </aside>}
    <div className="workspace-body">
      <header className="topbar">
        {(collapsed || compact) && <button className="icon-button" aria-label="打开会话列表" title="打开会话列表"
          aria-haspopup={compact ? "dialog" : undefined} onClick={() => compact ? setDrawer(true) : setCollapsed(false)}>
          <PanelLeftOpen aria-hidden />
        </button>}
        {home && (compact || collapsed) ? brand : !home && <h1 className="session-title" title={title}>
          {enterprise && <span className="session-enterprise-label">企业知识 · </span>}{title}
        </h1>}
        <div className="top-actions">
          <div className="jump-target" ref={setJumpTarget} />
          {(collapsed || compact) && <button className="icon-button" title="新建会话" aria-label="新建会话" onClick={newSession}>
            <SquarePen aria-hidden />
          </button>}
          <button className="icon-button" onClick={toggleTheme} aria-label={themeLabel} title={themeLabel}>
            {dark ? <Sun aria-hidden /> : <Moon aria-hidden />}
          </button>
        </div>
      </header>
      {home && <Landscape dark={dark} />}
      <SessionContent key={active.id} active={active} create={(text) => { setHistoryLocation(undefined); create(text); }}
        fork={(ref) => { setHistoryLocation(undefined); fork(ref); }} sessions={visible} select={choose}
        historyLocation={historyLocation} jumpTarget={jumpTarget} search={search} searchSessions={searchSessions}
        openSearchMatch={chooseMatch} onKnowledge={openKnowledge} onLearning={openLearning} closeSearch={() => setSearch(false)} />
    </div>
    {deleteTarget && sessions.includes(deleteTarget) && <DeleteSessionDialog session={deleteTarget} onClose={() => setDeleteTarget(undefined)}
      onDelete={async () => {
        await deleteSession(deleteTarget);
        if (deleteTarget === active) {
          setHistoryLocation(undefined);
          setDrawer(false);
        }
      }} />}
    {knowledge && <KnowledgeWorkspace target={knowledge.target} learningId={knowledge.learningId} onClose={() => setKnowledge(undefined)}
      onEnterprise={newEnterpriseSession} onChanged={(action) => {
        if (action === "exclude" || action === "delete" || action === "withdraw") recheckKnowledgeAccess();
        if (action === "include") void refreshDirectory();
      }} />}
  </div>;
}

function SessionContent({ active, create, fork, sessions, select, historyLocation, jumpTarget, search, searchSessions,
  openSearchMatch, onKnowledge, onLearning, closeSearch }: Pick<WorkspaceProps,
  "active" | "create" | "fork" | "sessions" | "select" | "searchSessions" | "openSearchMatch"> & {
  historyLocation?: HistoryLocation; jumpTarget: HTMLElement | null; search: boolean; closeSearch: () => void; onKnowledge: (target: KnowledgeTarget) => void;
  onLearning: (id: string) => void;
}) {
  const { storage: tab, controller } = active;
  const { submit, retry, reconnect, stop } = controller;
  const state = controller.getSnapshot();
  const [draft, setDraft] = useState(() => tab.current.draft);
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string>();
  const [recoveryNotice, setRecoveryNotice] = useState<ReturnType<typeof tab.saveDraft>>();
  const input = useRef<HTMLTextAreaElement>(null);
  const { phase, question, readOnly } = state;
  const home = phase === "idle";
  const enterprise = tab.current.mode === "enterprise";
  const revisable = canReviseTurn(phase);
  const busy = phase === "restoring" || phase === "running" || phase === "stopping" || phase === "disconnected";
  const canRevise = revisable && !readOnly && Boolean(question) && state.retryable !== false && !state.error?.parentUnavailable;
  const mode: ComposerMode = readOnly ? "draft" : draft.revision && !busy ? "revision"
    : home || (revisable && !question) ? "new"
    : phase === "completed" ? "followup" : "draft";

  useEffect(() => {
    const title = document.title;
    if (tabLabels[phase]) document.title = `${tabLabels[phase]} · ${title}`;
    return () => { document.title = title; };
  }, [phase]);

  useLayoutEffect(() => {
    setRecoveryNotice(tab.saveDraft(draft));
  }, [tab, draft, state.id]);

  useEffect(() => {
    if (tab.current.fork && phase === "completed" && !readOnly) input.current?.focus({ preventScroll: true });
  }, [tab, phase, readOnly]);

  function focusEnd(text: string) {
    input.current?.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const field = input.current;
      // The preceding click can close a native dialog and restore its own focus.
      field?.focus();
      field?.setSelectionRange(text.length, text.length);
    });
  }
  const fill = useCallback((text: string) => {
    setDraft((current) => replaceDraft(current, { text, fresh: false }));
    focusEnd(text);
  }, []);
  function editQuestion() {
    if (!revisable) {
      fill(question);
      return;
    }
    const text = draft.revision ? draft.text : question || draft.text;
    if (!canRevise) {
      create(text);
      return;
    }
    setDraft((current) => replaceDraft(current, { text, fresh: true, revision: true }));
    focusEnd(text);
  }
  function restore() {
    if (!draft.original) return;
    setDraft(draft.original);
    focusEnd(draft.original.text);
  }
  async function addFiles(files: readonly File[]) {
    const result = await readAttachments(files);
    if (result.items.length) setAttachments((current) => [...current, ...result.items]);
    setAttachmentError(result.errors.length ? result.errors.join(" ") : undefined);
  }
  function removeAttachment(id: string) {
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentError(undefined);
  }
  function send(text: string, intent: Exclude<ComposerMode, "draft">) {
    if (busy || readOnly || (!text.trim() && !attachments.length)) return;
    const question = attachmentQuestion(text, attachments);
    const images = imagePayload(attachments);
    if (intent === "revision") {
      if (canRevise && submit(question, intent, images, attachments.some(({ kind }) => kind === "text"))) {
        setDraft(keepFollowupDraft);
        setAttachments([]);
      }
      return;
    }
    if (submit(question, intent, images, attachments.some(({ kind }) => kind === "text"))) {
      setDraft(blankDraft);
      setAttachments([]);
      setAttachmentError(undefined);
    }
  }
  function retryQuestion() {
    if (retry()) setDraft(keepFollowupDraft);
  }

  return <>
    <main>
      {home ? <><Signal /><h1>{enterprise ? "企业知识会话" : "今天想查什么数据？"}</h1></> :
        <Conversation state={state} enterprise={enterprise} historyLocation={historyLocation} jumpTarget={jumpTarget} onEdit={editQuestion}
          position={active.position} onQuote={fill} onFork={fork} onRetry={retryQuestion} onReconnect={reconnect}
          onReadOnly={() => create(draft.text.trim() ? draft.text : question)}
          onStop={stop} onLeave={() => create()} onKnowledge={onKnowledge} onLearning={onLearning} />}
      <div className="input-area">
        {enterprise && <p className="enterprise-session-notice" id="enterprise-session-notice"
          title="可查阅企业知识、企业资料和表结构">
          把资料交给分析师整理，由它判断哪些内容适合团队复用。发布的条目和选用的原话对获准成员可见。此会话无法访问私聊与业务查询结果。
        </p>}
        <Composer input={input} draft={draft.text} home={home} mode={mode} enterprise={enterprise}
          attachments={attachments} attachmentError={attachmentError} onFiles={addFiles} onRemoveAttachment={removeAttachment}
          draftHint={readOnly ? "可保留草稿" : mode === "revision" && !canRevise ? "原问答无法继续。可新建会话。" : draftHints[phase]}
          sendDisabled={mode === "revision" && !canRevise}
          onUseAsNew={draft.revision && !canRevise ? () => create(draft.text) : undefined}
          setDraft={(text, replacesSelection) => {
            const { original, ...current } = draft;
            setDraft(replacesSelection ? replaceDraft(draft, { ...current, text }) : { ...current, original, text });
          }}
          restore={draft.original && (draft.original.text || draft.original.fresh !== draft.fresh) ? restore : undefined}
          restoreLabel={draft.fresh && draft.original?.fresh === false
            ? phase === "completed" ? "切回追问" : "返回追问草稿" : undefined}
          onSubmit={() => { if (mode !== "draft") send(draft.text, mode); }} />
        {recoveryNotice && <p role="status" className="draft-hint">
          {recoveryNotice === "draft-too-long" ? "有草稿内容超过保存上限，刷新后会丢失。"
            : recoveryNotice === "draft-unavailable" ? "草稿无法保存，刷新后会丢失。"
            : "这个标签页无法保存问答，请在本页继续。"}
        </p>}
      </div>
      {home && !enterprise && <Examples onChoose={fill} />}
    </main>
    {search && <SessionSearch sessions={sessions} select={select} onClose={closeSearch} searchSessions={searchSessions}
      openSearchMatch={openSearchMatch} onExample={(text) => { closeSearch(); fill(text); }} />}
  </>;
}
