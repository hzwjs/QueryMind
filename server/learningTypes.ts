import type { KnowledgeCitation, KnowledgeScope, KnowledgeSource } from "./knowledgeTypes.ts";

export type LearningWhen = "idle" | "at" | "knowledge_changed" | "connected" | "skip";
export type LearningEventKind = Exclude<LearningWhen, "skip">;
export type LearningStatus = "waiting" | "running" | "pausing" | "paused" | "canceling" | "canceled" |
  "completed" | "skipped" | "rescheduled" | "interrupted" | "failed" | "stop_unconfirmed";
export type LearningAction = "pause" | "resume" | "cancel";
export type LearningCitation = { id: string; topic: string };

export type LearningItem = LearningCitation & {
  scope: KnowledgeScope;
  when: LearningWhen;
  at?: number;
  reason?: string;
  requiresOpportunity?: boolean;
  yielding?: boolean;
  wake?: { kind: LearningEventKind; at: number };
  status: LearningStatus;
  createdAt: number;
  updatedAt: number;
};

export type LearningDetail = LearningItem & {
  answer?: string;
  evidence: Array<KnowledgeSource & { consulted: boolean }>;
  knowledge: KnowledgeCitation[];
  followUps: LearningItem[];
};
