import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  ArrowUp, CalendarDays, ChartColumn, ChartPie, ChevronDown, Columns2, Paperclip, TrendingUp, Undo2, X,
} from "lucide-react";
import type { ComposerAttachment } from "./input.ts";

export const examples = [
  { icon: TrendingUp, title: "变化趋势", text: "过去 30 天，每天的记录数有什么变化？" },
  { icon: ChartColumn, title: "分组统计", text: "查看上月各分组的记录数，按数量从高到低排列。" },
  { icon: ChartPie, title: "类别占比", text: "统计各类别的记录数，分别占总数的百分之几？" },
  { icon: Columns2, title: "同期对比", text: "对比本月和上月同期的记录数，差值是多少？" },
];

export function Examples({ onChoose }: { onChoose: (text: string) => void }) {
  return <div className="examples" role="group" aria-label="问题示例">
    {examples.map(({ icon: Icon, title, text }) =>
      <button type="button" key={title} onClick={() => onChoose(text)} title={text}>
        <Icon aria-hidden />{title}
      </button>)}
  </div>;
}

export type ComposerMode = "new" | "followup" | "draft" | "revision";

type Props = {
  input: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  setDraft: (text: string, replacesSelection?: boolean) => void;
  onSubmit: () => void;
  restore?: () => void;
  restoreLabel?: string;
  onUseAsNew?: () => void;
  sendDisabled?: boolean;
  mode: ComposerMode;
  home: boolean;
  draftHint?: string;
  enterprise?: boolean;
  attachments?: ComposerAttachment[];
  attachmentError?: string;
  onFiles?: (files: readonly File[]) => void;
  onRemoveAttachment?: (id: string) => void;
};

type DateEdit = { before: string; after: string; start: number; end: number; caret: number };

export function Composer({ input, draft, setDraft, onSubmit, mode, home, restore, restoreLabel = "恢复草稿",
  draftHint, onUseAsNew, sendDisabled, enterprise, attachments = [], attachmentError,
  onFiles = () => {}, onRemoveAttachment = () => {} }: Props) {
  const isDraft = mode === "draft";
  const followup = mode === "followup";
  const revision = mode === "revision";
  const canSend = !isDraft && !sendDisabled && Boolean(draft.trim() || attachments.length);
  const contextLabel = isDraft ? "追问草稿" : revision ? "编辑本次查询" : !home && !followup ? "新问题" : undefined;
  const inputLabel = enterprise ? "企业知识输入" : followup ? "追问" : "数据问题";
  const sendLabel = enterprise ? "交给分析师整理"
    : followup || isDraft ? "发送追问" : revision ? "发送修改后的问题" : "发送问题";
  const sendTitle = isDraft || sendDisabled ? draftHint : `${enterprise ? sendLabel : "发送"} (Enter) · Shift + Enter 换行`;
  const [dates, setDates] = useState<"insert" | "replace" | null>(null);
  const dateEdit = useRef<DateEdit | null>(null);
  const duration = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    const field = input.current!;
    function resize() {
      field.style.height = "auto";
      field.style.height = field.scrollHeight + "px";
    }
    resize();
    let measuredWidth = field.getBoundingClientRect().width;
    const observer = new ResizeObserver(() => {
      const width = field.getBoundingClientRect().width;
      if (width === measuredWidth) return;
      measuredWidth = width;
      resize();
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [draft, input, home]);

  useLayoutEffect(() => {
    if (!dates) return;
    duration.current?.querySelector<HTMLButtonElement>(".time-options button")?.focus({ preventScroll: true });
    const closeOutside = (event: Event) => {
      if (!duration.current?.contains(event.target as Node)) setDates(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setDates(null);
        toggle.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", escape);
    };
  }, [dates]);

  function applyDate(edit: DateEdit, undo = false) {
    setDraft(undo ? edit.before : edit.after, edit.start !== edit.end);
    input.current?.focus();
    requestAnimationFrame(() => input.current?.setSelectionRange(
      undo ? edit.start : edit.caret, undo ? edit.end : edit.caret,
    ));
  }

  function insertDate(period: string) {
    const { selectionStart: start, selectionEnd: end } = input.current!;
    const after = draft.slice(0, start) + period + draft.slice(end);
    dateEdit.current = { before: draft, after, start, end, caret: start + period.length };
    setDates(null);
    applyDate(dateEdit.current);
  }

  return <form className={`composer${isDraft ? " composer-draft" : ""}${enterprise ? " composer-enterprise" : ""}`} onSubmit={(event) => {
    event.preventDefault();
    if (canSend) onSubmit();
  }} onDragOver={(event) => {
    if (!isDraft && !sendDisabled && event.dataTransfer.types.includes("Files")) event.preventDefault();
  }} onDrop={(event) => {
    if (isDraft || sendDisabled || !event.dataTransfer.files.length) return;
    event.preventDefault();
    onFiles(Array.from(event.dataTransfer.files));
  }}>
    {contextLabel && <div className="composer-context">
      <label className="composer-label" htmlFor="query-input">{contextLabel}</label>
      {(isDraft || sendDisabled) && <span className="draft-hint" id="draft-hint">{draftHint}</span>}
      {onUseAsNew && <button type="button" className="text-action draft-switch" onClick={onUseAsNew}>在新会话中编辑</button>}
    </div>}
    {!!attachments.length && <div className="composer-attachments" aria-label="已添加的附件">
      {attachments.map((attachment) => <div className="attachment-chip" key={attachment.id}>
        {attachment.kind === "image" ? <img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt="" /> : <Paperclip aria-hidden />}
        <span title={attachment.name}>{attachment.name}</span>
        <button type="button" className="attachment-remove" aria-label={`移除附件 ${attachment.name}`} title={`移除附件 ${attachment.name}`}
          onClick={() => onRemoveAttachment(attachment.id)}><X aria-hidden /></button>
      </div>)}
    </div>}
    <textarea id="query-input" ref={input} value={draft} rows={1} autoComplete="off" enterKeyHint={isDraft ? "enter" : "send"}
      autoFocus={home && matchMedia("(hover: hover) and (pointer: fine)").matches}
      aria-label={contextLabel ? undefined : inputLabel}
      aria-describedby={[enterprise && "enterprise-session-notice", (isDraft || sendDisabled) && "draft-hint"].filter(Boolean).join(" ") || undefined}
      aria-keyshortcuts="/" title="聚焦输入框 (/)"
      placeholder={revision ? "修改问题…" : enterprise ? "提供资料、补充口径或提问…"
        : isDraft || followup ? "输入问题…" : home ? "描述你想查询的数据…" : "提出一个新问题…"}
      onChange={(event) => {
        dateEdit.current = null;
        setDraft(event.target.value);
      }}
      onPaste={(event) => {
        if (isDraft || sendDisabled) return;
        const files = Array.from(event.clipboardData.files);
        if (!files.length) return;
        event.preventDefault();
        onFiles(files);
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        // Only intercept the latest programmatic date edit. Keyboard input keeps native undo.
        const edit = dateEdit.current;
        if (edit && (event.metaKey || event.ctrlKey) && !event.altKey) {
          const key = event.key.toLowerCase();
          const undo = key === "z" && !event.shiftKey;
          const redo = (key === "z" && event.shiftKey) || (key === "y" && event.ctrlKey);
          if ((undo && draft === edit.after) || (redo && draft === edit.before)) {
            event.preventDefault();
            applyDate(edit, undo);
            return;
          }
        }
        if (event.key !== "Enter" || event.shiftKey || isDraft) return;
        event.preventDefault();
        if (!event.repeat && canSend) event.currentTarget.form?.requestSubmit();
      }}
    />
    {attachmentError && <p className="attachment-error" role="alert">{attachmentError}</p>}
    <div className="composer-actions">
      <input ref={fileInput} className="sr-only" type="file" multiple accept="image/jpeg,image/png,image/gif,image/webp,.txt,.md,.markdown,.csv,.tsv,.json,.js,.jsx,.ts,.tsx,.css,.html,.xml,.yaml,.yml,.sql,.log,.toml,.ini,.conf,.sh,.py,.java,.go,.rs,.c,.cpp,.h"
        onChange={(event) => {
          if (event.target.files?.length) onFiles(Array.from(event.target.files));
          event.currentTarget.value = "";
        }} />
      {!isDraft && !sendDisabled && <button type="button" className="icon-button" aria-label="添加图片或文件" title="添加图片或文件"
        onClick={() => fileInput.current?.click()}><Paperclip aria-hidden /></button>}
      <div className="time-picker" ref={duration}>
        <button className={home ? "text-action" : "icon-button"} ref={toggle} type="button"
          aria-label="插入时间" title="插入时间" aria-expanded={Boolean(dates)} onClick={() => {
            const field = input.current!;
            setDates(dates ? null : field.selectionStart === field.selectionEnd ? "insert" : "replace");
          }}>
          <CalendarDays aria-hidden />{home && <>插入时间<ChevronDown className="chevron" aria-hidden /></>}
        </button>
        {dates && <div role="group" aria-label="时间范围" className="time-options">
          {dates === "replace" && <span>将替换选中的文字</span>}
          {["今天", "昨天", "近 7 天", "近 30 天", "本月", "上月"].map((period) =>
            <button key={period} type="button" onClick={() => insertDate(period)}>{period}</button>)}
        </div>}
      </div>
      {restore && <button type="button" className="text-action restore" onClick={restore}
        title={restoreLabel} aria-label={restoreLabel}>
        <Undo2 aria-hidden />{restoreLabel === "恢复草稿" ? <span>恢复<span>草稿</span></span> : <span>{restoreLabel}</span>}
      </button>}
      {home && !restore && !isDraft && !sendDisabled && <span className="enter-hint" aria-hidden="true">
        {enterprise ? "Enter 整理" : "Enter 发送"}　Shift + Enter 换行
      </span>}
      <button className={enterprise ? canSend ? "primary" : "text-action" : "send"} disabled={!canSend}
        style={enterprise ? { marginInlineStart: "auto" } : undefined} aria-label={sendLabel} title={sendTitle}>
        {enterprise ? sendLabel : <ArrowUp aria-hidden />}
      </button>
    </div>
  </form>;
}
