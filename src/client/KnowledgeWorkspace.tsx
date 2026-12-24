import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, BookOpen, Building2, FileText, Search } from "lucide-react";
import type {
  KnowledgeChange, KnowledgeDetail, KnowledgeScope, KnowledgeSource, KnowledgeSummary, KnowledgeVersion,
} from "../../server/knowledgeTypes.ts";
import { AnswerText } from "./AnswerText.tsx";
import { Dialog } from "./Dialog.tsx";
import { knowledgeClient, KnowledgeRequestError } from "./knowledgeApi.ts";
import { LearningRecords } from "./LearningRecords.tsx";

export type KnowledgeTarget = { id: string; version?: number; source?: number };
type KnowledgeSelection = KnowledgeTarget & { excludedSummary?: KnowledgeSummary };
type ScopeFilter = KnowledgeScope | "all";
type Load<T> = { value: T; error?: never } | { value?: never; error: string };
const correctionFields = ["title", "path", "appliesTo", "body"] as const;
type CorrectionField = typeof correctionFields[number];
type CorrectionBase = Pick<KnowledgeDetail, CorrectionField>;
type Correction = CorrectionBase & { reason: string };
type CorrectionDraft = {
  baseVersion: number;
  base: CorrectionBase;
  values: Correction;
  conflicts: CorrectionField[];
};
type DetailRead = { version?: number; rebase?: true };
type Confirm = { action: "delete" | "withdraw" | "rollback"; version?: number };
type Saved = (action: KnowledgeChange["action"], status: string, excludedSummary?: KnowledgeSummary) => void;

const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const versionActions: Record<KnowledgeVersion["action"], string> = {
  create: "创建", revise: "修订", rollback: "回退", withdraw: "撤回",
};
const sourceNames: Record<KnowledgeSource["kind"], string> = {
  question: "用户原话", correction: "用户纠正", repository: "企业资料", schema: "表结构",
  result: "历史结果", message: "会话原文", knowledge: "知识条目",
};
const confirmation = {
  delete: { title: "删除条目", description: "删除后，条目及其历史版本将无法访问。", button: "确认删除" },
  withdraw: { title: "撤回条目", description: "条目将退出使用。你可以查看版本记录并回退。", button: "确认撤回" },
  rollback: { title: "回退版本", description: "回退会创建一个新版本，保留修订记录。", button: "确认回退" },
};
const correctionLabels: Record<CorrectionField, string> = {
  title: "知识标题", path: "目录路径", appliesTo: "适用范围", body: "知识正文",
};

export function createCorrectionDraft({ version, title, path, appliesTo, body }: KnowledgeDetail): CorrectionDraft {
  const base = { title, path, appliesTo, body };
  return { baseVersion: version, base, values: { ...base, reason: "" }, conflicts: [] };
}

export function rebaseCorrectionDraft(draft: CorrectionDraft, current: KnowledgeDetail): CorrectionDraft {
  const next = createCorrectionDraft(current);
  next.values.reason = draft.values.reason;
  for (const field of correctionFields) {
    const mine = draft.values[field];
    const previous = draft.base[field];
    const latest = next.base[field];
    const unresolved = draft.conflicts.includes(field);
    if (mine !== previous || unresolved) next.values[field] = mine;
    if (mine !== latest && (unresolved || (mine !== previous && latest !== previous))) next.conflicts.push(field);
  }
  return next;
}

export function resolveCorrectionField(draft: CorrectionDraft, field: CorrectionField, choice: "mine" | "latest"): CorrectionDraft {
  if (!draft.conflicts.includes(field)) return draft;
  return {
    ...draft,
    values: choice === "mine" ? draft.values : { ...draft.values, [field]: draft.base[field] },
    conflicts: draft.conflicts.filter((pending) => pending !== field),
  };
}

export function correctionChange(draft: CorrectionDraft): Extract<KnowledgeChange, { action: "correct" }> | undefined {
  const { body, title, reason } = draft.values;
  if (draft.conflicts.length || !title.trim() || !body.trim() || !reason.trim()) return;
  return { action: "correct", baseVersion: draft.baseVersion, ...draft.values };
}

function scopeName(scope: KnowledgeScope) {
  return scope === "enterprise" ? "企业" : "个人";
}

function requestError(error: unknown) {
  return error instanceof KnowledgeRequestError ? error.message : "这次未能读取知识，请重试。";
}

function accessDenied(error: unknown) {
  return error instanceof KnowledgeRequestError && (error.status === 403 || error.status === 404);
}

function exclusionSummary(detail: KnowledgeDetail): KnowledgeSummary {
  const { id, title, path, scope, status, updatedAt, canDelete, currentVersion } = detail;
  return { id, title, path, scope, status, updatedAt, canDelete, version: currentVersion, excluded: true };
}

export function matchingKnowledge(items: KnowledgeSummary[], scope: ScopeFilter, showExcluded: boolean) {
  return items.filter((item) => (scope === "all" || item.scope === scope) && (showExcluded || !item.excluded));
}

export function KnowledgeWorkspace({ target, learningId, onClose, onEnterprise, onChanged }: {
  target?: KnowledgeTarget;
  learningId?: string;
  onClose: () => void;
  onEnterprise: () => void;
  onChanged: (action: KnowledgeChange["action"]) => void;
}) {
  const [selection, setSelection] = useState<KnowledgeSelection | undefined>(target);
  const [showLearning, setShowLearning] = useState(learningId !== undefined);
  const [learningSelection, setLearningSelection] = useState(learningId);
  const [scope, setScope] = useState<ScopeFilter>("all");
  const [showExcluded, setShowExcluded] = useState(false);
  const [query, setQuery] = useState("");
  const [term, submitTerm] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState("");
  const [list, setList] = useState<Load<KnowledgeSummary[]>>();
  const composing = useRef(false);
  const filter = useRef<HTMLInputElement>(null);
  const selected = useRef<KnowledgeSelection | undefined>(target);
  const listRequest = useRef<AbortController>(undefined);
  const title = "知识工作区";

  useEffect(() => {
    if (showLearning) return;
    const controller = new AbortController();
    listRequest.current = controller;
    knowledgeClient.list(term, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setList({ value: items });
    }, (error: unknown) => {
      if (!controller.signal.aborted) setList({ error: requestError(error) });
    });
    return () => {
      controller.abort();
      if (listRequest.current === controller) listRequest.current = undefined;
    };
  }, [term, refresh, showLearning]);

  function setSelected(value: KnowledgeSelection | undefined) {
    selected.current = value;
    setSelection(value);
  }

  function select(value: KnowledgeTarget | undefined) {
    const excludedSummary = value && list?.value?.find((item) => item.id === value.id && item.excluded);
    setSelected(value && { ...value, excludedSummary });
  }

  function refreshList() {
    listRequest.current?.abort();
    setList(undefined);
    setRefresh((old) => old + 1);
  }

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (composing.current) return;
    const value = query.trim();
    if (value === term) refreshList();
    else {
      listRequest.current?.abort();
      setList(undefined);
      submitTerm(value);
    }
  }

  function returnToList() {
    select(undefined);
    requestAnimationFrame(() => filter.current?.focus());
  }

  const entries = list?.value ? matchingKnowledge(list.value, scope, showExcluded) : [];
  const catalogSummary = selection && list?.value?.find((item) => item.id === selection.id);
  const excludedSummary = catalogSummary ? catalogSummary.excluded ? catalogSummary : undefined : selection?.excludedSummary;

  const onSaved: Saved = (action, message, summary) => {
    setStatus(message);
    refreshList();
    onChanged(action);
    if (selection && selected.current?.id === selection.id &&
        selected.current.version === selection.version && selected.current.source === selection.source) {
      if (action === "delete") returnToList();
      else if (summary) setSelected({ id: selection.id, excludedSummary: summary });
      else if (action === "include" || selection.version !== undefined) setSelected({ id: selection.id });
    }
  };

  return <Dialog title={title} onClose={onClose} className="knowledge-workspace">
    <div className="knowledge-toolbar">
      <button className="text-action" onClick={onEnterprise}><Building2 aria-hidden />新建企业知识会话</button>
      <button className="text-action" onClick={() => setShowLearning(!showLearning)}>
        {showLearning ? "知识目录" : "学习记录"}
      </button>
      {!showLearning && status && <p role="status">{status}</p>}
    </div>
    {showLearning ? <LearningRecords selected={learningSelection} onSelect={setLearningSelection} onKnowledge={(value) => {
      select(value);
      setShowLearning(false);
    }} /> : <div className={`knowledge-columns${selection ? " has-knowledge-detail" : ""}`}>
      <nav aria-label="知识目录" className="knowledge-catalog">
        <form className="knowledge-search" onSubmit={submitSearch}>
          <div className="search">
            <Search aria-hidden />
            <input type="search" ref={filter} aria-label="搜索知识" placeholder="关键词" title="按标题、正文、目录或适用范围搜索"
              autoComplete="off" value={query} data-initial-focus={target ? undefined : true}
              onChange={(event) => setQuery(event.target.value)}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { composing.current = false; }} />
          </div>
          <button className="text-action" type="submit">搜索</button>
        </form>
        <div role="group" aria-label="知识范围" className="knowledge-filters">
          {(["all", "personal", "enterprise"] as const).map((value) =>
            <button key={value} type="button" aria-pressed={scope === value} onClick={() => setScope(value)}>
              {value === "all" ? "全部" : scopeName(value)}
            </button>)}
        </div>
        <label className="knowledge-excluded">
          <input type="checkbox" checked={showExcluded} onChange={(event) => setShowExcluded(event.target.checked)} />
          显示已排除
        </label>
        {!list && <p className="knowledge-status" role="status">正在加载知识目录…</p>}
        {list?.error && <p className="knowledge-status" role="alert">{list.error} <button className="text-action" onClick={refreshList}>重试</button></p>}
        {list?.value && !entries.length && <p className="knowledge-status" role="status">
          {term ? "没有匹配的知识条目。" : "这个范围没有可显示的知识条目。"}
        </p>}
        <ul className="knowledge-list">
          {entries.map((item) => <li key={item.id}>
            <button aria-current={selection?.id === item.id || undefined} onClick={() => select({ id: item.id })}>
              <BookOpen aria-hidden />
              <span><strong>{item.title}</strong><small>
                {scopeName(item.scope)} · 第 {item.version} 版{item.status === "withdrawn" && " · 已撤回"}{item.excluded && " · 对我已排除"}
              </small></span>
            </button>
          </li>)}
        </ul>
      </nav>
      {selection ? <div className="knowledge-main">
        <button className="text-action knowledge-back" onClick={returnToList}><ArrowLeft aria-hidden />返回目录</button>
        {excludedSummary ?
          <ExcludedKnowledge key={JSON.stringify([excludedSummary.id, excludedSummary.version])}
            item={excludedSummary} onSaved={onSaved} onRefresh={() => {
              setQuery("");
              submitTerm("");
              refreshList();
            }} /> :
          <KnowledgeEntry key={JSON.stringify([selection.id, selection.version, selection.source])}
            target={selection} onSelect={select} onSaved={onSaved} onRefreshList={refreshList} />}
      </div> : <p className="knowledge-placeholder">从目录选择条目，查看正文、依据和版本记录。</p>}
    </div>}
  </Dialog>;
}

function ExcludedKnowledge({ item, onSaved, onRefresh }: {
  item: KnowledgeSummary; onSaved: Saved; onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  async function change(action: "include" | "delete") {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await knowledgeClient.change(item.id, { action, baseVersion: item.version });
      onSaved(action, action === "include" ? "已恢复使用。" : "已删除条目。");
    } catch (failure) {
      setError(requestError(failure));
    } finally {
      setBusy(false);
    }
  }

  return <section className="knowledge-detail" aria-label="已排除的知识" aria-busy={busy}>
    <header>
      <p className="knowledge-meta">{scopeName(item.scope)}知识 · 第 {item.version} 版 · 对我已排除</p>
      <h3 ref={heading} tabIndex={-1}>{item.title}</h3>
      {item.path && <p className="knowledge-meta">{item.path}</p>}
    </header>
    <p>恢复使用后可查看正文、依据和版本记录。</p>
    <div className="knowledge-actions">
      <button className="primary" disabled={busy} onClick={() => void change("include")}>恢复使用</button>
      {item.canDelete && <button className="text-action knowledge-delete" disabled={busy} onClick={() => setConfirm(true)}>删除条目</button>}
    </div>
    {confirm && <section className="knowledge-confirm" aria-label={confirmation.delete.title}>
      <h4>{confirmation.delete.title}</h4>
      <p>{confirmation.delete.description}</p>
      <div className="knowledge-actions">
        <button className="text-action" disabled={busy} onClick={() => setConfirm(false)}>取消</button>
        <button className="primary" disabled={busy} onClick={() => void change("delete")}>{confirmation.delete.button}</button>
      </div>
    </section>}
    {error && <p className="knowledge-status" role="alert">{error}
      <button className="text-action" disabled={busy} onClick={() => { setError(undefined); onRefresh(); }}>加载当前摘要</button>
    </p>}
  </section>;
}

function KnowledgeEntry({ target, onSelect, onSaved, onRefreshList }: {
  target: KnowledgeTarget;
  onSelect: (target: KnowledgeTarget) => void;
  onSaved: Saved;
  onRefreshList: () => void;
}) {
  const { id, version } = target;
  const [detail, setDetail] = useState<Load<KnowledgeDetail>>();
  const [read, setRead] = useState<DetailRead>({ version });
  const [editing, setEditing] = useState<CorrectionDraft>();
  const [confirm, setConfirm] = useState<Confirm>();
  const [source, setSource] = useState(target.source);
  const [sourcesOpen, setSourcesOpen] = useState(target.source !== undefined);
  const [error, setError] = useState<KnowledgeRequestError | Error>();
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const correctionTitle = useRef<HTMLInputElement>(null);
  const conflictReview = useRef<HTMLDivElement>(null);
  const confirmPanel = useRef<HTMLElement>(null);
  const editorOpen = editing !== undefined;

  useEffect(() => {
    const request = new AbortController();
    knowledgeClient.detail(id, read.version, request.signal).then((value) => {
      if (request.signal.aborted) return;
      if (read.rebase) {
        setEditing((draft) => draft && rebaseCorrectionDraft(draft, value));
        setError(undefined);
      }
      setDetail({ value });
    }, (cause: unknown) => {
      if (request.signal.aborted) return;
      if (accessDenied(cause)) {
        setEditing(undefined);
        setConfirm(undefined);
        setSource(undefined);
        setSourcesOpen(false);
        setError(undefined);
      }
      setDetail({ error: requestError(cause) });
    });
    return () => request.abort();
  }, [id, read]);

  useEffect(() => {
    if (detail?.value) (editorOpen ? conflictReview.current ?? correctionTitle.current : heading.current)?.focus();
  }, [detail, editorOpen]);
  useEffect(() => {
    if (confirm) confirmPanel.current?.focus();
  }, [confirm]);

  function refreshDetail(next = read, selectedSource?: number) {
    setDetail(undefined);
    setSource(selectedSource);
    if (selectedSource !== undefined) setSourcesOpen(true);
    setRead({ ...next });
  }

  function viewVersion(next: KnowledgeTarget) {
    if (next.id === id && next.version === version && next.source === target.source) {
      setEditing(undefined);
      setConfirm(undefined);
      setError(undefined);
      refreshDetail({ version }, target.source);
    } else {
      onSelect(next);
    }
  }

  async function change(update: KnowledgeChange, message: string) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await knowledgeClient.change(id, update);
      setEditing(undefined);
      setConfirm(undefined);
      const summary = update.action === "exclude" && detail?.value ? exclusionSummary(detail.value) : undefined;
      if (summary || update.action === "delete") {
        setDetail(undefined);
        setSource(undefined);
      } else {
        refreshDetail({ version: read.version });
      }
      onSaved(update.action, message, summary);
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new Error("改动未保存。请重试。");
      if (accessDenied(failure)) {
        setEditing(undefined);
        setConfirm(undefined);
        setDetail({ error: failure.message });
        setSource(undefined);
        setSourcesOpen(false);
      } else {
        setError(failure);
      }
    } finally {
      setBusy(false);
    }
  }

  if (!detail) return <p className="knowledge-status" role="status">正在获取条目…</p>;
  if (detail.error !== undefined) return <p className="knowledge-status" role="alert">{detail.error}
    <button className="text-action" onClick={() => refreshDetail(read, read.version === version ? target.source : undefined)}>重试</button>
  </p>;
  const item = detail.value;
  const current = item.version === item.currentVersion;
  const active = current && item.status === "active" && !item.excluded;
  const baseVersion = item.currentVersion;
  const confirmAction = confirm && confirmation[confirm.action];
  const conflict = error instanceof KnowledgeRequestError && error.status === 409;
  const correction = editing && correctionChange(editing);
  const canSaveCorrection = active && !busy && !conflict && editing?.baseVersion === item.version && !!correction;

  function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (canSaveCorrection && correction) void change(correction, "已保存纠正。");
  }

  function edit(field: keyof Correction, value: string) {
    setEditing((draft) => draft && { ...draft, values: { ...draft.values, [field]: value } });
  }

  function applyConfirmation() {
    if (!confirm) return;
    if (confirm.action === "rollback" && confirm.version !== undefined) {
      void change({ action: "rollback", baseVersion, version: confirm.version }, "已回退并建立新版本。");
    } else if (confirm.action === "delete") {
      void change({ action: "delete", baseVersion }, "已删除条目。");
    } else if (confirm.action === "withdraw") {
      void change({ action: "withdraw", baseVersion }, "已撤回条目。");
    }
  }

  return <section className="knowledge-detail" aria-label="知识详情" aria-busy={busy}>
    <header>
      <p className="knowledge-meta">
        {scopeName(item.scope)}知识 · 第 {item.version} 版 · {date.format(item.updatedAt)}
        {item.status === "withdrawn" && " · 已撤回"}
        {item.excluded && " · 对我已排除"}
      </p>
      <h3 tabIndex={-1} ref={heading}>{item.title}</h3>
      {item.path && <p className="knowledge-meta">{item.path}</p>}
      {!current && <button className="text-action" onClick={() => onSelect({ id })}>查看当前第 {item.currentVersion} 版</button>}
    </header>
    {item.appliesTo && <section>
      <h4>适用范围</h4>
      <p className="knowledge-applies">{item.appliesTo}</p>
    </section>}
    {item.body && <section aria-label="当前版本正文" className="answer knowledge-body"><AnswerText text={item.body} /></section>}

    {item.sources.length > 0 && <details className="knowledge-disclosure" open={sourcesOpen}
      onToggle={(event) => setSourcesOpen(event.currentTarget.open)}>
      <summary>依据原件</summary>
      <ul className="knowledge-sources">
        {item.sources.map((entry) => <li key={entry.index}>
          <button className="text-action" aria-expanded={source === entry.index}
            onClick={() => setSource((shown) => shown === entry.index ? undefined : entry.index)}>
            <FileText aria-hidden /><span>{sourceNames[entry.kind]} · {entry.label}
              {entry.note && ` · 第 ${entry.note.version} 版${entry.note.source === undefined ? "" : ` · 来源 ${entry.note.source}`}`}
            </span>
          </button>
          {source === entry.index && <SourceDetail key={entry.index} id={id} version={item.version} entry={entry} onSelect={viewVersion} />}
        </li>)}
      </ul>
    </details>}
    {item.versions.length > 0 && <details className="knowledge-disclosure">
      <summary>版本记录</summary>
      <ol className="knowledge-versions">
        {item.versions.map((history) => <li key={history.version}>
          <div>
            <strong>第 {history.version} 版 · {versionActions[history.action]}</strong>
            <p className="knowledge-meta">{date.format(history.updatedAt)}
              {history.restoredFrom !== undefined && ` · 回退自第 ${history.restoredFrom} 版`}
            </p>
            {history.reason && <p>{history.reason}</p>}
          </div>
          <div className="knowledge-actions">
            <button className="text-action" disabled={history.version === item.version}
              onClick={() => viewVersion(history.version === version ? target : { id, version: history.version })}>查看第 {history.version} 版</button>
            {current && !item.excluded && history.version < baseVersion && history.action !== "withdraw" &&
              <button className="text-action" disabled={busy || conflict}
                onClick={() => { setEditing(undefined); setConfirm({ action: "rollback", version: history.version }); }}>
                回退到第 {history.version} 版
              </button>}
          </div>
        </li>)}
      </ol>
    </details>}
    {current && <div className="knowledge-actions">
      {active && !editorOpen && <button className="text-action" disabled={busy || conflict} onClick={() => {
        setConfirm(undefined);
        setEditing(createCorrectionDraft(item));
      }}>纠正这个版本</button>}
      {active && <button className="text-action" disabled={busy || conflict}
          onClick={() => void change({ action: "exclude", baseVersion }, "已从我的知识中排除。")}>对我排除</button>}
      {active && item.canDelete && <button className="text-action" disabled={busy || conflict}
        onClick={() => { setEditing(undefined); setConfirm({ action: "withdraw" }); }}>撤回条目</button>}
      {item.canDelete && <button className="text-action knowledge-delete" disabled={busy || conflict}
        onClick={() => { setEditing(undefined); setConfirm({ action: "delete" }); }}>删除条目</button>}
    </div>}
    {editing && <form className="knowledge-editor" onSubmit={correct}>
      <h4>纠正第 {editing.baseVersion} 版</h4>
      {item.scope === "enterprise" && <p className="knowledge-notice">新正文和纠正说明会向工作区内有权查看此条目的成员开放。</p>}
      {!active && <p role="status">当前条目无法提交纠正。</p>}
      {editing.conflicts.length > 0 && <div ref={conflictReview} tabIndex={-1} className="knowledge-conflicts">
        <p role="status">你和其他成员修改了相同字段。请选择每个字段要保留的内容。</p>
        {editing.conflicts.map((field) => <fieldset key={field} className="knowledge-conflict">
          <legend>{correctionLabels[field]}发生冲突</legend>
          <dl className="knowledge-conflict-values">
            <div><dt>我的改动</dt><dd>{editing.values[field] || "（空）"}</dd></div>
            <div><dt>当前版本</dt><dd>{editing.base[field] || "（空）"}</dd></div>
          </dl>
          <div className="knowledge-actions">
            <button type="button" className="text-action"
              onClick={() => setEditing((draft) => draft && resolveCorrectionField(draft, field, "mine"))}>保留我的改动</button>
            <button type="button" className="text-action"
              onClick={() => setEditing((draft) => draft && resolveCorrectionField(draft, field, "latest"))}>使用当前版本</button>
          </div>
        </fieldset>)}
      </div>}
      <label>知识标题<input ref={correctionTitle} required value={editing.values.title} onChange={(event) => edit("title", event.target.value)} /></label>
      <label>目录路径<input value={editing.values.path} onChange={(event) => edit("path", event.target.value)} /></label>
      <label>适用范围<input value={editing.values.appliesTo} onChange={(event) => edit("appliesTo", event.target.value)} /></label>
      <div className="knowledge-edit-field">
        <label htmlFor="knowledge-correction-body">知识正文</label>
        <textarea id="knowledge-correction-body" rows={7} required value={editing.values.body}
          onChange={(event) => edit("body", event.target.value)} />
      </div>
      <div className="knowledge-edit-field">
        <label htmlFor="knowledge-correction-reason">纠正说明</label>
        <textarea id="knowledge-correction-reason" rows={3} required value={editing.values.reason}
          onChange={(event) => edit("reason", event.target.value)} />
      </div>
      <div className="knowledge-actions">
        <button className="text-action" type="button" onClick={() => setEditing(undefined)}>取消</button>
        <button className="primary" type="submit" disabled={!canSaveCorrection}>保存纠正</button>
      </div>
    </form>}
    {confirmAction && <section className="knowledge-confirm" aria-label={confirmAction.title} ref={confirmPanel} tabIndex={-1}>
      <h4>{confirmAction.title}{confirm?.version !== undefined && `至第 ${confirm.version} 版`}</h4>
      <p>{confirmAction.description}</p>
      <div className="knowledge-actions">
        <button className="text-action" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button>
        <button className="primary" disabled={busy || conflict} onClick={applyConfirmation}>{confirmAction.button}</button>
      </div>
    </section>}
    {busy && <p className="knowledge-status" role="status">正在保存变更…</p>}
    {error && <div className="knowledge-status" role="alert">
      <p>{requestError(error)}</p>
      {conflict && <button className="text-action" onClick={() => {
        setConfirm(undefined);
        refreshDetail({ rebase: true });
        onRefreshList();
      }}>加载当前版本</button>}
    </div>}
  </section>;
}

function SourceDetail({ id, version, entry, onSelect }: {
  id: string; version: number; entry: KnowledgeSource; onSelect: (target: KnowledgeTarget) => void;
}) {
  const [source, setSource] = useState<Load<string>>();
  const { index, note } = entry;
  useEffect(() => {
    const request = new AbortController();
    knowledgeClient.source(id, version, index, request.signal).then(({ text }) => {
      if (!request.signal.aborted) setSource({ value: text });
    }, (error: unknown) => {
      if (!request.signal.aborted) setSource({ error: requestError(error) });
    });
    return () => request.abort();
  }, [id, version, index]);
  return <div className="knowledge-original">
    {!source ? <p className="knowledge-status" role="status">正在读取依据原件…</p> :
      source.error !== undefined ? <p className="knowledge-status" role="alert">{source.error}</p> :
        <pre tabIndex={0} aria-label="依据原文">{source.value}</pre>}
    {note && <button className="text-action" onClick={() => onSelect(note)}>
      打开所引用的第 {note.version} 版{note.source === undefined ? "" : ` · 来源 ${note.source}`}
    </button>}
  </div>;
}
