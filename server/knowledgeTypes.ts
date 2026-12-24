// Browser contracts expose knowledge versions, never a private run or Pi locator.
export type KnowledgeScope = "personal" | "enterprise";
export type KnowledgeCitation = {
  id: string;
  version: number;
  title: string;
  scope: KnowledgeScope;
  action: "read" | "create" | "revise" | "withdraw" | "rollback";
};
export type KnowledgeSummary = {
  id: string;
  version: number;
  title: string;
  path: string;
  scope: KnowledgeScope;
  status: "active" | "withdrawn";
  updatedAt: number;
  excluded: boolean;
  canDelete: boolean;
};
export type KnowledgeSource = {
  kind: "question" | "correction" | "repository" | "schema" | "result" | "message" | "knowledge";
  label: string;
  index: number;
  // A linked note opens at the cited version.
  note?: { id: string; version: number; source?: number };
};
export type KnowledgeVersion = {
  version: number;
  updatedAt: number;
  action: Exclude<KnowledgeCitation["action"], "read">;
  reason?: string;
  restoredFrom?: number;
};
export type KnowledgeDetail = KnowledgeSummary & {
  body: string;
  appliesTo: string;
  sources: KnowledgeSource[];
  versions: KnowledgeVersion[];
  currentVersion: number;
};
export type KnowledgeChange =
  | { action: "correct"; baseVersion: number; body: string; reason: string; title?: string; path?: string; appliesTo?: string }
  | { action: "exclude" | "include" | "delete" | "withdraw"; baseVersion: number }
  | { action: "rollback"; baseVersion: number; version: number };
