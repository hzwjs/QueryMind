import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, Check, CircleAlert,
  Copy, Expand, GitBranch, PencilLine, Quote, RotateCcw, Square, SquarePen, WifiOff,
} from "lucide-react";
import type { QueryState } from "./useQuery.ts";
import type { KnowledgeCitation } from "../../server/knowledgeTypes.ts";
import type { LearningCitation } from "../../server/learningTypes.ts";
import { canReviseTurn, readOnlyMessage } from "./queryState.ts";
import type { ReadingPosition } from "./queryRecovery.ts";
import { TurnAnswer } from "./openui.tsx";
import { Dialog } from "./Dialog.tsx";
import type { QueryImage } from "./input.ts";

const phaseLabels = {
  idle: "", restoring: "正在恢复问答", running: "回答中", stopping: "正在停止", completed: "问答完成",
  failed: "问答失败", stopped: "已停止", stop_unconfirmed: "停止未确认", disconnected: "连接中断",
};

function Duration({ elapsed }: { elapsed: number }) {
  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  return <span className="elapsed" title="问答用时" aria-label={`问答用时 ${minutes} 分 ${seconds % 60} 秒`}>
    {minutes}:{String(seconds % 60).padStart(2, "0")}
  </span>;
}

type ActivityState = Pick<QueryState, "phase" | "progress" | "waitStartedAt" | "startedAt" | "waitMs">;

const PiProgress = memo(function PiProgress({ lines }: { lines: string[] }) {
  const track = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const content = track.current!;
    const viewport = content.parentElement!;
    let block = 0;
    let row = 0;
    let shownAt = performance.now();
    let timer: number;
    // Track the Pi block across reflows, since earlier text can wrap differently.
    function advance() {
      window.clearTimeout(timer);
      const height = viewport.getBoundingClientRect().height;
      if (!height) return;
      const trackBox = content.getBoundingClientRect();
      const current = content.children[block].getBoundingClientRect();
      const last = Math.max(0, Math.round(current.height / height) - 1);
      row = Math.min(row, last);
      const offset = current.top - trackBox.top + row * height;
      content.style.transform = `translateY(${-offset}px)`;
      const remaining = Math.round((trackBox.height - offset) / height) - 1;
      if (remaining <= 0) return;
      const dwell = Math.max(550, 1600 / remaining);
      timer = window.setTimeout(() => {
        if (row < last) row++;
        else {
          block++;
          row = 0;
        }
        shownAt = performance.now();
        advance();
      }, Math.max(0, shownAt + dwell - performance.now()));
    }
    const observer = new ResizeObserver(advance);
    observer.observe(content);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, []);
  return <div className="work-status" role="status" aria-atomic="false">
    <div ref={track}>{lines.map((line, index) => <div key={index}>{line}</div>)}</div>
  </div>;
});

function Activity({ state, children }: { state: ActivityState; children: ReactNode }) {
  const { phase, progress, waitStartedAt } = state;
  const active = phase === "running" || phase === "stopping";
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (waitStartedAt === null) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [waitStartedAt]);
  const currentWait = waitStartedAt === null ? 0 : Math.max(0, now - waitStartedAt);
  return <div className="activity">
    <div className="activity-heading">
      <img src="/querymind.svg" alt="" />
      <strong className="activity-name">QueryMind</strong>
      <span className={`phase ${phase}`}>
        {(active || phase === "restoring") && <span className="pulse" aria-hidden><i /><i /><i /></span>}
        {phase !== "completed" && phaseLabels[phase]}
        {state.startedAt !== null && <Duration elapsed={state.waitMs + currentWait} />}
      </span>
      {children}
    </div>
    {phase === "running" && !!progress?.length && <PiProgress lines={progress} />}
  </div>;
}

function Sources({ sources }: { sources: QueryState["sources"] }) {
  if (!sources.length) return null;
  return <details className="thread-details sources">
    <summary>查阅资料</summary>
    <ul>{sources.map(({ path, ranges }) => <li key={path}>
      <code>{path}</code> <span>{ranges.join("、")}</span>
    </li>)}</ul>
  </details>;
}

const knowledgeActions: Record<KnowledgeCitation["action"], string> = {
  read: "引用", create: "创建", revise: "修订", withdraw: "撤回", rollback: "回退",
};

function KnowledgeLinks({ references, onOpen }: {
  references: KnowledgeCitation[]; onOpen: (reference: KnowledgeCitation) => void;
}) {
  return <section className="turn-knowledge" aria-label="知识引用">
    <ul>
      {references.map((reference) => <li key={JSON.stringify([reference.id, reference.version])}>
        <button className="text-action" aria-haspopup="dialog" onClick={() => onOpen(reference)}>
          {knowledgeActions[reference.action]} {reference.title} · 第 {reference.version} 版
        </button>
      </li>)}
    </ul>
  </section>;
}

function LearningLinks({ records, onOpen }: {
  records: LearningCitation[]; onOpen: (id: string) => void;
}) {
  return <section className="turn-knowledge" aria-label="学习安排">
    <ul>
      {records.map(({ id, topic }) => <li key={id}>
        <button className="text-action" aria-haspopup="dialog" onClick={() => onOpen(id)}>
          学习安排 · {topic}
        </button>
      </li>)}
    </ul>
  </section>;
}

function CopyButton({ text, label }: { text: () => string; label: string }) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timeout = window.setTimeout(() => setFeedback(""), 2200);
    return () => window.clearTimeout(timeout);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text());
      setFeedback("已复制");
    } catch {
      setFeedback("复制失败，请选择文本复制");
    }
  }
  return <div className="copy">
    <button className="text-action" aria-label={label} title={label} onClick={copy}>
      {feedback === "已复制" ? <Check aria-hidden /> : <Copy aria-hidden />}<span>复制</span>
    </button>
    <span role="status">{feedback}</span>
  </div>;
}

function answerText(element: HTMLElement) {
  const copy = element.cloneNode(true) as HTMLElement;
  copy.querySelectorAll("[data-copy-exclude]").forEach((item) => item.remove());
  return copy.innerText;
}

function AnswerActions({ children, retry, quote, fork, getText, hasView }: {
  children: ReactNode; retry?: () => void; quote?: () => void; fork?: () => void; getText?: () => string; hasView: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <div className="answer-actions">
      {getText && <CopyButton label={hasView ? "复制回答和结果" : "复制回答"} text={getText} />}
      {retry && <button className="text-action" onClick={retry} title="重查原问题" aria-label="重查原问题">
        <RotateCcw aria-hidden /><span>重查</span>
      </button>}
      {quote && <button className="text-action" onClick={quote} title="引用问题" aria-label="引用问题">
        <Quote aria-hidden /><span>引用问题</span>
      </button>}
      {fork && <button className="text-action" onClick={fork} title="从这里继续" aria-label="从这里继续">
        <GitBranch aria-hidden /><span>从这里继续</span>
      </button>}
      {hasView && <button className="text-action expand" aria-label="展开结果" aria-haspopup="dialog" title="展开结果" onClick={() => setExpanded(true)}>
        <Expand aria-hidden /><span>展开结果</span>
      </button>}
    </div>
    {expanded && <Dialog title="查询结果" className="expanded" onClose={() => setExpanded(false)}>
      <div className="full-result">{children}</div>
    </Dialog>}
  </>;
}

function Bubble({ text, images = [] }: { text: string; images?: QueryImage[] }) {
  return <div className="bubble">
    <p>{text}</p>
    {!!images.length && <div className="message-images" aria-label="图片附件">
      {images.map((image, index) => <img key={`${image.mimeType}-${index}`} src={`data:${image.mimeType};base64,${image.data}`} alt={`图片附件 ${index + 1}`} />)}
    </div>}
  </div>;
}

type TurnActions = {
  onEdit: () => void;
  onStop: () => void;
  onRetry: () => void;
  onReconnect: () => void;
  onLeave: () => void;
};

export type HistoryLocation = { ref: string; kind: "user" | "assistant" };

type Props = TurnActions & {
  state: QueryState; position?: ReadingPosition; onQuote: (text: string) => void;
  jumpTarget?: HTMLElement | null;
  historyLocation?: HistoryLocation;
  enterprise?: boolean;
  onFork?: (ref: string) => void; onReadOnly?: () => void;
  onKnowledge?: (reference: KnowledgeCitation) => void;
  onLearning?: (id: string) => void;
};

function FailureActions({ retryFirst, editLabel, onEdit, onRetry }: {
  retryFirst: boolean; editLabel: string; onEdit: () => void; onRetry?: () => void;
}) {
  const edit = <button className={retryFirst ? "text-action" : "primary"} onClick={onEdit}>
    <PencilLine aria-hidden />{editLabel}
  </button>;
  const retry = onRetry && <button className={retryFirst ? "primary" : "text-action"} onClick={onRetry}>
    <RotateCcw aria-hidden />重试原问题
  </button>;
  return <div className="buttons">{retryFirst ? <>{retry}{edit}</> : <>{edit}{retry}</>}</div>;
}

type TurnRecord = QueryState["previous"][number];

const Turn = memo(function Turn({ turn, enterprise, live, actions, onQuote, onFork, onReadOnly, onKnowledge, onLearning, turnRef, latestRef }: {
  turn: TurnRecord; live?: QueryState; actions?: TurnActions; onQuote?: Props["onQuote"];
  enterprise?: boolean;
  onFork?: Props["onFork"]; onReadOnly?: Props["onReadOnly"];
  onKnowledge?: Props["onKnowledge"];
  onLearning?: Props["onLearning"];
  turnRef?: Ref<HTMLElement>; latestRef?: Ref<HTMLDivElement>;
}) {
  const { question, sources, openui, ref, images } = turn;
  const phase = live?.phase ?? "completed";
  const error = live?.error;
  const disconnected = phase === "disconnected";
  const result = useRef<HTMLDivElement>(null);
  const revisable = canReviseTurn(phase);
  const readOnly = live?.readOnly;
  const editable = actions && !readOnly && (phase === "completed" || revisable);
  const unavailable = readOnly || live?.retryable === false || error?.parentUnavailable;
  const retry = live && !unavailable ? actions?.onRetry : undefined;
  const quote = onQuote && question ? () => onQuote(question) : undefined;
  const fork = onFork && ref ? () => onFork(ref) : undefined;
  const editLabel = revisable && (unavailable || !question) ? "在新会话中编辑" : "编辑问题";
  const hasAnswer = Boolean(turn.answer || openui);
  const answer = <TurnAnswer text={turn.answer} openui={openui} />;
  const activity: ActivityState = live ?? {
    phase, waitStartedAt: null,
    startedAt: turn.waitMs === undefined ? null : turn.startedAt ?? null, waitMs: turn.waitMs ?? 0,
  };

  return <article className={live ? "current-turn" : "past-turn"} aria-label={live ? "本次问答" : "会话问答"}
    data-turn={turn.id} data-turn-ref={ref} ref={turnRef}>
      {(question || images?.length) && <div className="user-line">
      {editable && <button className="icon-button" title={editLabel} aria-label={editLabel} onClick={actions.onEdit}>
        <PencilLine aria-hidden />
      </button>}
      <Bubble text={question} images={live?.images ?? images} />
    </div>}
    <div className="latest" ref={latestRef}>
      <Activity state={activity}>
        {actions && phase === "running" && <button className="text-action stop" disabled={!live?.canStop} onClick={actions.onStop}>
          <Square aria-hidden />停止
        </button>}
        {phase === "completed" && (hasAnswer || retry || quote || fork) &&
          <AnswerActions retry={retry} quote={quote} fork={fork} hasView={Boolean(openui)}
            getText={hasAnswer ? () => result.current ? answerText(result.current) : turn.answer : undefined}>
            {answer}
          </AnswerActions>}
      </Activity>
      {(error || readOnly) && actions && <div className="failure">
        <p role="alert">{disconnected ? <WifiOff aria-hidden /> : <CircleAlert aria-hidden />}{error?.message ?? readOnlyMessage}</p>
        {readOnly && onReadOnly && <div className="buttons">
          <button className="primary" onClick={onReadOnly}><SquarePen aria-hidden />在新会话中编辑</button>
        </div>}
        {revisable && !readOnly && error && <FailureActions retryFirst={Boolean(retry && error.primaryAction === "retry")}
          editLabel={editLabel} onEdit={actions.onEdit} onRetry={question ? retry : undefined} />}
        {disconnected && <div className="buttons">
          <button className="primary" onClick={actions.onReconnect}>重新连接</button>
          <button className="text-action" onClick={actions.onLeave}>新建会话</button>
        </div>}
      </div>}
      {phase === "completed" && <>
        {hasAnswer && <div className="answer" ref={result}>{answer}</div>}
        {(live?.viewUnavailable || (!live && openui === null)) &&
          <p className="result-unavailable">本轮图表和明细无法恢复。</p>}
      </>}
      <Sources sources={sources} />
      {phase === "completed" && !!turn.knowledge?.length && onKnowledge &&
        <KnowledgeLinks references={turn.knowledge} onOpen={onKnowledge} />}
      {phase === "completed" && !!turn.learning?.length && onLearning &&
        <LearningLinks records={turn.learning} onOpen={onLearning} />}
      {phase === "completed" && enterprise &&
        !turn.knowledge?.some(({ scope, action }) => scope === "enterprise" && action !== "read") &&
        <p className="enterprise-turn-notice">本轮没有可查看的企业知识变更。文字回复不会共享。</p>}
    </div>
  </article>;
});

export function Conversation({ state, enterprise, position, historyLocation, jumpTarget, onQuote, onFork, onReadOnly, onKnowledge, onLearning, ...actions }: Props) {
  const { id, phase, error, previous, historyUnavailable, historyPending, readOnly } = state;
  const hasProgress = !!state.progress?.length;
  const firstId = previous[0]?.id ?? id;
  const latest = useRef<HTMLDivElement>(null);
  const activeTurn = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const lastTurn = useRef<number>(undefined);
  const firstTurn = useRef<{ id: number; top: number }>(undefined);
  const lastScrollTop = useRef(0);
  const restoring = useRef(false);
  const pendingPosition = useRef(position?.top === undefined ? undefined : { ...position });
  const located = useRef<HistoryLocation>(undefined);
  const nearBottom = useRef(true);
  const [showLatest, setShowLatest] = useState(false);

  function rememberPosition(viewport: HTMLDivElement) {
    if (phase === "restoring" || pendingPosition.current) return;
    lastScrollTop.current = viewport.scrollTop;
    if (position) {
      const viewportTop = viewport.getBoundingClientRect().top;
      const turns = viewport.querySelectorAll<HTMLElement>("[data-turn-ref]");
      const anchor = Array.from(turns).find((element) => element.getBoundingClientRect().bottom > viewportTop);
      position.top = viewport.scrollTop;
      position.ref = anchor?.dataset.turnRef;
      position.offset = anchor ? viewportTop - anchor.getBoundingClientRect().top : undefined;
    }
    nearBottom.current = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= 36;
    setShowLatest(!nearBottom.current);
  }

  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    if (phase === "restoring") {
      if (!restoring.current && !pendingPosition.current && position?.top !== undefined) pendingPosition.current = { ...position };
      restoring.current = true;
      return;
    }
    const firstView = lastTurn.current === undefined;
    const newTurn = lastTurn.current !== id;
    const resume = restoring.current;
    restoring.current = false;
    lastTurn.current = id;
    const turnTop = (turnId: number) => {
      const element = viewport.querySelector(`[data-turn="${turnId}"] > :first-child`);
      return element && element.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop;
    };
    const earlier = firstTurn.current;
    const retainedTop = earlier ? turnTop(earlier.id) : null;
    const historyOffset = earlier && retainedTop !== null ? retainedTop - earlier.top : 0;
    let found = false;
    if (historyLocation && located.current !== historyLocation) {
      const turn = Array.from(viewport.querySelectorAll<HTMLElement>("[data-turn-ref]"))
        .find(({ dataset }) => dataset.turnRef === historyLocation.ref);
      if (!turn && historyPending) return;
      located.current = historyLocation;
      if (turn) {
        const anchor = historyLocation.kind === "assistant" ? turn.querySelector(".answer") ?? turn : turn;
        viewport.scrollTop += anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top - 12;
        pendingPosition.current = undefined;
        viewport.focus({ preventScroll: true });
        found = true;
      }
    }
    const saved = pendingPosition.current;
    if (saved) {
      const anchor = saved.ref && viewport.querySelector(`[data-turn-ref="${saved.ref}"]`);
      if (!anchor && saved.ref && historyPending) return;
      pendingPosition.current = undefined;
      viewport.scrollTop = anchor && saved.offset !== undefined
        ? viewport.scrollTop + anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top + saved.offset
        : saved.top ?? 0;
    } else if (!found && !newTurn && historyOffset !== 0) {
      // Recovery can prepend earlier turns above the content being read.
      viewport.scrollTop = lastScrollTop.current + historyOffset;
    } else if (!found && (firstView || resume || newTurn || nearBottom.current)) {
      const anchor = newTurn ? activeTurn.current : latest.current;
      if (anchor) {
        const offset = anchor.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        // Stop at the start of a long response so the user can read it in order.
        viewport.scrollTop += Math.max(0, offset - 12);
      }
    }
    const top = turnTop(firstId);
    firstTurn.current = top === null ? undefined : { id: firstId, top };
    rememberPosition(viewport);
  }, [id, phase, error, position, firstId, historyUnavailable, historyPending, historyLocation, hasProgress]);

  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport || phase === "restoring") return;
    let height = viewport.clientHeight;
    const observer = new ResizeObserver(() => {
      // A growing draft or the on-screen keyboard can shrink the viewport without a scroll event.
      if (viewport.clientHeight < height && nearBottom.current) viewport.scrollTop = viewport.scrollHeight;
      height = viewport.clientHeight;
      rememberPosition(viewport);
    });
    observer.observe(viewport);
    observer.observe(viewport.querySelector(".thread")!);
    return () => observer.disconnect();
  }, [phase, position]);

  const missingMatch = historyLocation && phase !== "restoring" && !error && !historyPending &&
    state.ref !== historyLocation.ref && !previous.some(({ ref }) => ref === historyLocation.ref);

  function jumpToLatest() {
    const viewport = scroll.current;
    if (!viewport) return;
    viewport.scrollTop = viewport.scrollHeight;
    viewport.focus({ preventScroll: true });
  }

  return <>
    <div className={`conversation is-${phase}`} ref={scroll} onScroll={(event) => rememberPosition(event.currentTarget)}
      role="region" aria-label="会话内容" tabIndex={0}>
      <span role="status" className="sr-only">
        {phase !== "running" && phase !== "stopping" && phaseLabels[phase]}
      </span>
      <div className="thread">
        {missingMatch && <p className="result-unavailable" role="status">未能定位搜索命中的问答。</p>}
        {historyUnavailable && <p className="result-unavailable">部分较早的问答无法恢复。</p>}
        {previous.map((turn) => <Turn key={turn.id} turn={turn} enterprise={enterprise} onQuote={onQuote} onFork={readOnly ? undefined : onFork}
          onKnowledge={onKnowledge} onLearning={onLearning} />)}
        <Turn key={id} turn={state} enterprise={enterprise} live={state} actions={actions} onFork={readOnly ? undefined : onFork}
          onReadOnly={onReadOnly} onKnowledge={onKnowledge} onLearning={onLearning} turnRef={activeTurn} latestRef={latest} />
      </div>
    </div>
    {showLatest && phase !== "restoring" && jumpTarget && createPortal(
      <button className="jump-latest icon-button" onClick={jumpToLatest} aria-label="回到最新问答" title="回到最新问答">
        <ArrowDown aria-hidden />
      </button>, jumpTarget)}
  </>;
}
