import type { ReadSource } from "./turnArchive.ts";
import type { LearningEventKind, LearningWhen } from "./learningTypes.ts";

export type LearningPlanInput = {
  topic: string;
  when: LearningWhen;
  at?: string;
  noteId?: string;
  reason?: string;
  sources?: string[];
};

export type LearningWake = { kind: LearningEventKind; at: number; eventId?: number; noteId?: string; version?: number };
export type LearningPlanReceipt = { ok: boolean; id?: string; code?: string; message?: string };
export type LearningTools = {
  mode: "foreground" | "background";
  plan(input: LearningPlanInput, callId: string): Promise<LearningPlanReceipt>;
  sources?(): Promise<ReadSource[]>;
};
