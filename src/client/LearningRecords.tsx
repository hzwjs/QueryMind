import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, Clock3, FileText } from "lucide-react";
import type { LearningAction, LearningDetail, LearningItem, LearningStatus, LearningWhen } from "../../server/learningTypes.ts";
import { AnswerText } from "./AnswerText.tsx";
import type { KnowledgeTarget } from "./KnowledgeWorkspace.tsx";
import { learningClient, LearningRequestError } from "./learningApi.ts";

const statusLabels: Record<LearningStatus, [string, string]> = {
  waiting: ["等待触发", "neutral"],
  running: ["学习中", "active"],
  pausing: ["正在暂停", "warning"],
  paused: ["已暂停", "warning"],
  canceling: ["正在取消", "warning"],
  canceled: ["已取消", "neutral"],
  completed: ["已完成", "active"],
  skipped: ["已跳过", "neutral"],
  rescheduled: ["已改期", "neutral"],
  interrupted: ["已中断", "warning"],
  failed: ["学习失败", "error"],
  stop_unconfirmed: ["取消未确认", "warning"],
};

const whenLabels: Record<LearningWhen, string> = {
  idle: "前台空闲时", connected: "服务接入时", knowledge_changed: "指定笔记更新时", at: "指定时间", skip: "跳过",
};
const eventLabels = {
  idle: "前台空闲", connected: "服务接入", knowledge_changed: "指定笔记更新", at: "到达安排时间",
};
const actions: Record<LearningAction, string> = { pause: "暂停学习", resume: "继续学习", cancel: "取消学习" };
const knowledgeActions = { read: "引用", create: "创建", revise: "修订", withdraw: "撤回", rollback: "回退" };
const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const refreshDelayMs = 2_500;
const observableStatuses = new Set<LearningStatus>(["waiting", "running", "pausing", "paused", "canceling"]);
type Load<T> = { value: T; error?: never } | { value?: never; error: string };

function displayTime(milliseconds: number) {
  return Number.isFinite(milliseconds) && Math.abs(milliseconds) <= 8.64e15 ? timeFormat.format(milliseconds) : "";
}

function scopeName(scope: LearningItem["scope"]) {
  return scope === "enterprise" ? "企业知识" : "个人知识";
}

export function learningStatusLabel(item: Pick<LearningItem, "status" | "yielding">) {
  if (item.status === "running" && item.yielding) return ["让出前台资源", "warning"] as const;
  return statusLabels[item.status] ?? ["状态未知", "neutral"];
}

export function learningActions(item: Pick<LearningItem, "status" | "requiresOpportunity">): LearningAction[] {
  switch (item.status) {
    case "waiting": return item.requiresOpportunity ? ["pause", "resume", "cancel"] : ["pause", "cancel"];
    case "running": return ["pause", "cancel"];
    case "pausing":
    case "paused": return ["resume", "cancel"];
    default: return [];
  }
}

function errorMessage(error: unknown) {
  return error instanceof LearningRequestError ? error.message : "学习记录暂时无法连接。请重试。";
}

function Status({ item, announce = false }: { item: LearningItem; announce?: boolean }) {
  const [label, tone] = learningStatusLabel(item);
  return <span className={`phase learning-status is-${tone}`} role={announce ? "status" : undefined}>{label}</span>;
}

function useLearningRead<T>(read: (signal: AbortSignal) => Promise<T>, suspended = false,
  observe: (value: T) => boolean = () => true) {
  const [load, setLoad] = useState<Load<T>>();
  const [generation, setGeneration] = useState(0);
  function refresh() { setGeneration((value) => value + 1); }
  useEffect(() => {
    if (suspended) return;
    const session = new AbortController();
    let timer: number | undefined;
    let request: AbortController | undefined;
    function loadNow() {
      window.clearTimeout(timer);
      request?.abort();
      if (document.hidden || session.signal.aborted) return;
      const current = request = new AbortController();
      let observing = true;
      void read(current.signal).then(
        (value) => {
          if (current.signal.aborted) return;
          setLoad({ value });
          observing = observe(value);
        },
        (error: unknown) => { if (!current.signal.aborted) setLoad({ error: errorMessage(error) }); },
      ).finally(() => {
        if (observing && !current.signal.aborted && !session.signal.aborted) timer = window.setTimeout(loadNow, refreshDelayMs);
      });
    }
    loadNow();
    document.addEventListener("visibilitychange", loadNow);
    return () => {
      session.abort();
      request?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", loadNow);
    };
  }, [read, suspended, generation, observe]);
  return { load, setLoad, refresh };
}

function HistoryList({ records, onSelect }: { records: LearningItem[]; onSelect: (id: string) => void }) {
  return <ul className="knowledge-list learning-list">
    {records.map((item) => <li key={item.id}>
      <button id={`learning-row-${item.id}`} onClick={() => onSelect(item.id)}>
        <Clock3 aria-hidden />
        <span><strong>{item.topic}</strong><small>{scopeName(item.scope)} · {displayTime(item.createdAt)}</small></span>
        <Status item={item} />
      </button>
    </li>)}
  </ul>;
}

async function loadRecords(signal: AbortSignal) {
  return (await learningClient.list(signal)).items;
}

function observeAll() { return true; }

export function observeLearningDetail(item: Pick<LearningDetail, "status" | "followUps">) {
  return observableStatuses.has(item.status) || item.followUps.some(({ status }) => observableStatuses.has(status));
}

export function learningKnowledgeNotice(item: Pick<LearningDetail, "status" | "answer" | "scope" | "knowledge">) {
  const concluded = item.status === "completed" || item.status === "rescheduled" ||
    (item.status === "skipped" && Boolean(item.answer));
  if (concluded && !item.knowledge.some(({ action }) => action !== "read")) {
    return `本次研究没有可查看的${scopeName(item.scope)}变更。`;
  }
}

export function LearningRecords({ selected, onSelect, onKnowledge }: {
  selected: string | undefined; onSelect: (id?: string) => void; onKnowledge: (target: KnowledgeTarget) => void;
}) {
  const lastSelection = useRef<string>(undefined);
  useEffect(() => {
    if (selected) lastSelection.current = selected;
  }, [selected]);
  if (selected) return <RecordDetail key={selected} id={selected} back={() => onSelect()} onSelect={onSelect} onKnowledge={onKnowledge} />;
  return <RecordList onSelect={onSelect} focusId={lastSelection.current} />;
}

function RecordList({ onSelect, focusId }: { onSelect: (id?: string) => void; focusId?: string }) {
  const { load, refresh } = useLearningRead(loadRecords, false, observeAll);
  const panel = useRef<HTMLElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (focusId && load && !focused.current) {
      focused.current = true;
      (document.getElementById(`learning-row-${focusId}`) ?? panel.current)?.focus();
    }
  }, [focusId, load]);
  return <section className="learning-pane knowledge-catalog" aria-label="学习记录" ref={panel} tabIndex={-1}>
    {!load && <p className="knowledge-status" role="status">正在加载学习记录…</p>}
    {load?.error && <div className="knowledge-status" role="alert">
      {load.error}<button className="text-action" onClick={refresh}>重试</button>
    </div>}
    {load?.value && (load.value.length ? <HistoryList records={load.value} onSelect={onSelect} /> :
      <p className="knowledge-status" role="status">暂无学习记录。</p>)}
  </section>;
}

function RecordDetail({ id, back, onSelect, onKnowledge }: {
  id: string; back: () => void; onSelect: (id: string) => void; onKnowledge: (target: KnowledgeTarget) => void;
}) {
  const [busy, setBusy] = useState<LearningAction>();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [controlError, setControlError] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmation = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const change = useRef<AbortController>(undefined);
  const read = useCallback((signal: AbortSignal) => learningClient.detail(id, signal), [id]);
  const { load, setLoad, refresh } = useLearningRead(read, busy !== undefined, observeLearningDetail);
  const item = load?.value;
  const itemActions = item ? learningActions(item) : [];
  const knowledgeNotice = item && learningKnowledgeNotice(item);
  const showConfirmation = confirmCancel && itemActions.includes("cancel");
  useEffect(() => {
    heading.current?.focus();
    return () => change.current?.abort();
  }, []);
  useEffect(() => {
    if (showConfirmation) confirmation.current?.focus();
    if (confirmCancel && !showConfirmation) setConfirmCancel(false);
  }, [confirmCancel, showConfirmation]);

  async function control(action: LearningAction) {
    if (change.current || !itemActions.includes(action)) return;
    const request = change.current = new AbortController();
    setControlError(undefined);
    setConfirmCancel(false);
    setBusy(action);
    heading.current?.focus();
    try {
      const receipt = await learningClient.control(id, action, request.signal);
      if (!request.signal.aborted) {
        setLoad((current) => current?.value ? { value: { ...current.value, ...receipt } } : current);
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setControlError(error instanceof LearningRequestError && [403, 404].includes(error.status)
          ? "未能更改这条学习记录。请核对当前状态。" : "未收到操作回执。请核对当前状态。");
      }
    } finally {
      if (!request.signal.aborted) {
        change.current = undefined;
        refresh();
        setBusy(undefined);
      }
    }
  }

  return <section className="learning-pane knowledge-detail" aria-label="学习详情">
    <header>
      <button className="text-action" onClick={back}><ArrowLeft aria-hidden />返回学习记录</button>
      <h3 tabIndex={-1} ref={heading}>{item?.topic ?? "学习详情"}</h3>
      {item && <p className="knowledge-meta">{scopeName(item.scope)} · {displayTime(item.createdAt)}</p>}
    </header>
    {!load && <p className="knowledge-status" role="status">正在读取学习详情…</p>}
    {load?.error && <div className="knowledge-status" role="alert">
      {load.error}<button className="text-action" onClick={refresh}>重试</button>
    </div>}
    {item && <>
      <div className="learning-state">
        <Status item={item} announce />
        {item.when !== "skip" && <span className="knowledge-meta">{item.at === undefined ? whenLabels[item.when] : displayTime(item.at)}</span>}
      </div>
      {item.wake && <p className="knowledge-meta">由「{eventLabels[item.wake.kind]}」触发 · {displayTime(item.wake.at)}</p>}
      {item.requiresOpportunity && <p className="knowledge-meta">等待下一次前台空闲或继续指令。</p>}
      {itemActions.length > 0 && !showConfirmation && <div className="knowledge-actions">
        {itemActions.map((action) => <button key={action} className="text-action" disabled={!!busy}
          ref={action === "cancel" ? cancelButton : undefined} onClick={() => {
            if (action === "cancel") setConfirmCancel(true);
            else void control(action);
          }}>{actions[action]}</button>)}
      </div>}
      {showConfirmation && <section className="knowledge-confirm" aria-label="取消学习">
        <p>取消这项学习安排？</p>
        <div className="knowledge-actions">
          <button className="text-action" ref={confirmation} onClick={() => {
            setConfirmCancel(false);
            requestAnimationFrame(() => cancelButton.current?.focus());
          }}>保留安排</button>
          <button className="primary" onClick={() => void control("cancel")}>确认取消</button>
        </div>
      </section>}
      {busy && <p className="knowledge-status" role="status">正在提交{actions[busy]}请求…</p>}
      {controlError && <p className="knowledge-status" role="alert">{controlError}</p>}
      {item.reason && <section className="learning-section" aria-labelledby="learning-reason">
        <h4 id="learning-reason">安排原因</h4>
        <p>{item.reason}</p>
      </section>}
      {item.answer && <section className="learning-section" aria-labelledby="learning-answer">
        <h4 id="learning-answer">学习结果</h4>
        <div className="response"><AnswerText text={item.answer} collapseTables /></div>
      </section>}
      {knowledgeNotice && <p className="knowledge-meta">{knowledgeNotice}</p>}
      {!!item.knowledge.length && <section className="learning-section turn-knowledge" aria-label="关联知识">
        <h4>关联知识</h4>
        <ul>{item.knowledge.map((note) => <li key={`${note.id}/${note.version}`}>
          <button className="text-action" aria-label={`${note.title} · 第 ${note.version} 版`}
            onClick={() => onKnowledge(note)}>{knowledgeActions[note.action]} · {note.title} · 第 {note.version} 版</button>
        </li>)}</ul>
      </section>}
      {!!item.evidence.length && <section className="learning-section" aria-label="学习依据">
        <h4>学习依据</h4>
        <ul className="knowledge-sources">{item.evidence.map((entry) => <li key={JSON.stringify([entry.index, entry.label, entry.note])}>
          <Evidence id={id} entry={entry} onKnowledge={onKnowledge} />
        </li>)}</ul>
      </section>}
      {!!item.followUps.length && <section className="learning-section" aria-label="后续安排">
        <h4>后续安排</h4>
        <HistoryList records={item.followUps} onSelect={onSelect} />
      </section>}
    </>}
  </section>;
}

function Evidence({ id, entry, onKnowledge }: {
  id: string; entry: LearningDetail["evidence"][number]; onKnowledge: (target: KnowledgeTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  return <details className="knowledge-disclosure" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary><FileText aria-hidden />{entry.label}{entry.consulted ? " · 已查阅" : " · 选入安排"}</summary>
    {open && <EvidenceOriginal id={id} index={entry.index} />}
    {entry.note && <button className="text-action" onClick={() => onKnowledge(entry.note!)}>
      打开所引用的第 {entry.note.version} 版
    </button>}
  </details>;
}

function EvidenceOriginal({ id, index }: { id: string; index: number }) {
  const [load, setLoad] = useState<Load<string>>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    void learningClient.source(id, index, request.signal).then(
      ({ text }) => { if (!request.signal.aborted) setLoad({ value: text }); },
      (error: unknown) => { if (!request.signal.aborted) setLoad({ error: errorMessage(error) }); },
    );
    return () => request.abort();
  }, [id, index, attempt]);
  return <div className="knowledge-original">
    {!load && <p className="knowledge-status" role="status">正在读取依据原件…</p>}
    {load?.error && <div className="knowledge-status" role="alert">
      {load.error}<button className="text-action" onClick={() => {
        setLoad(undefined);
        setAttempt((value) => value + 1);
      }}>重试</button>
    </div>}
    {load?.value !== undefined && <pre tabIndex={0} aria-label="依据原文">{load.value}</pre>}
  </div>;
}
