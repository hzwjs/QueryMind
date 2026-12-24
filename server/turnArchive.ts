import type { JsonValue } from "@earendil-works/chord/json";
import type { EvidenceRecord, MvpResult } from "./types.ts";
import type { sourceInfo } from "./agentRead.ts";
import type { MemoryQuery } from "./memorySearch.ts";
import type { KnowledgeTools } from "./knowledgeContract.ts";
import type { LearningTools } from "./learningContract.ts";

export type ReadSourceInfo = ReturnType<typeof sourceInfo>;

export type ReadSource = {
  id: string;
  toolCallId: string;
  kind: string;
  text: string;
  completeness: "complete" | "partial" | "unknown";
  data?: JsonValue;
  previousDelivery?: { start: number; end: number; next?: number };
};

function historyHeading({ kind, id }: ReadSource) {
  return `[${kind} ${id}]\n`;
}

export function historyText(messages: ReadSource[]) {
  return messages.map((message) => historyHeading(message) + message.text).join("\n\n");
}

export type HistorySpan = { ref: string; start: number; end: number };

export function historySpans(messages: ReadSource[]): HistorySpan[] {
  let offset = 0;
  return messages.map((message) => {
    const start = offset + historyHeading(message).length;
    const end = start + message.text.length;
    offset = end + 2;
    return { ref: message.id, start, end };
  });
}

/** Keyword selections encode each chosen line as JSON before it is sent. */
export function projectHistorySpans(text: string, spans: HistorySpan[]): HistorySpan[] {
  let offset = 0;
  const projected: HistorySpan[] = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    const { start, end, text: body } = JSON.parse(line) as { start: number; end: number; text: string };
    const heading = JSON.stringify({ start, end, text: "" }).length - 2;
    for (const span of spans) {
      const from = Math.max(start, span.start);
      const to = Math.min(end, span.end);
      if (to <= from) continue;
      const encodedStart = JSON.stringify(body.slice(0, from - start)).length - 2;
      const encodedEnd = JSON.stringify(body.slice(0, to - start)).length - 2;
      projected.push({ ref: span.ref, start: offset + heading + encodedStart, end: offset + heading + encodedEnd });
    }
    offset += line.length + 1;
  }
  return projected;
}

export type ReadAttempt = {
  id: string;
  sourceId: string;
  toolCallId: string;
  model: string;
  start: number;
  end: number;
  status: "prepared" | "responded" | "failed" | "unconfirmed";
};

export type QueryReceipt = {
  requestId: string;
  executionId?: string;
  database?: string;
  settled: boolean;
  structured: boolean;
  unconfirmed?: boolean;
};

// A capability for one admitted turn. The caller cannot supply an owner,
// conversation, or storage path to widen the set of visible sources.
export interface TurnArchive {
  knowledge?: KnowledgeTools;
  learning?: LearningTools;
  waitForPermit?(signal?: AbortSignal): Promise<void>;
  beginLearningActivity?(): () => void;
  checkAccess?(): void;
  searchHistory?(query: MemoryQuery, signal?: AbortSignal): Promise<Omit<ReadSource, "toolCallId">>;
  saveReadSource(source: ReadSource): Promise<void>;
  readSource(id: string): Promise<ReadSource | undefined>;
  visibleStoredSources?(ids: readonly string[]): ReadonlySet<string>;
  listHistory(messagesOnly?: boolean): Promise<ReadSource[]>;
  listSourceInfo?(): Promise<ReadSourceInfo[]>;
  isHistoryVisible?(refs: readonly string[]): boolean;
  recordReadAttempt(attempt: ReadAttempt): Promise<void>;
  stageResult(result: MvpResult | undefined, evidence: EvidenceRecord[], viewSourceId?: string): void;
  recordQuery(receipt: QueryReceipt): void;
  executionBlocked?(): boolean;
}
