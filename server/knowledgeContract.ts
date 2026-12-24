import type { ReadSource } from "./turnArchive.ts";
import type { KnowledgeCitation, KnowledgeScope } from "./knowledgeTypes.ts";

export type NoteQuery = { query: string; scope?: KnowledgeScope; path?: string };
export type NoteRead = { id: string; version?: number; source?: number };
export type NoteWrite = {
  action: Exclude<KnowledgeCitation["action"], "read">;
  scope?: KnowledgeScope;
  id?: string;
  baseVersion?: number;
  title?: string;
  path?: string;
  body?: string;
  appliesTo?: string;
  reason?: string;
  sources?: string[];
  version?: number;
};
export type KnowledgeReceipt = {
  value: { ok: boolean; hitCount?: number; code?: string };
  text?: string;
  source?: Omit<ReadSource, "toolCallId">;
};
export type KnowledgeTools = {
  mode: KnowledgeScope;
  search(query: NoteQuery): Promise<KnowledgeReceipt>;
  read(input: NoteRead): Promise<KnowledgeReceipt>;
  write(input: NoteWrite, callId: string): Promise<KnowledgeReceipt>;
};
