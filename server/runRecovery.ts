import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import type { KnowledgeCitation } from "./knowledgeTypes.ts";
import type { LearningCitation } from "./learningTypes.ts";
import type { MvpEvent } from "./types.ts";
import type { PiUserInput } from "./userInput.ts";

export type RunReference = { runId: string; accessToken: string };
type Source = { source: "repository"; ref: string };
export type RecoveryTranscript = {
  knowledge?: KnowledgeCitation[];
  learning?: LearningCitation[];
  question: string;
  content?: PiUserInput;
  answer: string;
  evidence: Source[];
};

export type PublishedRecovery = RecoveryTranscript & { openui?: string | null };
export type RunRecovery = {
  owner: string;
  ref: string;
  question: string;
  content?: PiUserInput;
  parentId?: string;
  startedAt: number;
  waitMs: number;
};

export type RecoveryHistoryPage = {
  previous: Array<{
    ref?: string;
    transcript: PublishedRecovery;
    startedAt: number;
    waitMs: number;
    hasParent: boolean;
  }>;
  olderRef?: string;
};

export type RecoverySnapshot = RecoveryHistoryPage & {
  mode?: "enterprise";
  readOnly?: boolean;
  run: RunReference;
  parent?: RunReference;
  hasParent: boolean;
  question: string;
  content?: PiUserInput;
  startedAt: number;
  waitMs: number;
} & (
  | { published: PublishedRecovery }
  | { events: MvpEvent[]; activeWaitMs: number | null }
);

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isRecoveryRef(value: unknown): value is string {
  return typeof value === "string" && uuidV4.test(value);
}

export function sameOriginRecovery(request: Request) {
  const site = request.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const origin = request.get("origin");
  if (!origin) return true;
  return origin === `${request.protocol}://${request.get("host")}`;
}

// Browsers scope cookies by host and path, regardless of the port.
function recoveryCookieName(request: Request) {
  const port = request.get("host")?.match(/:(\d+)$/)?.[1] ?? (request.secure ? "443" : "80");
  return `querymind_recovery_${request.secure ? "https" : "http"}_${port}`;
}

export function createRecoveryCookie(key = randomBytes(32)) {
  const sign = (owner: string) => createHmac("sha256", key).update(owner).digest("base64url");
  function read(request: Request) {
    const cookieName = recoveryCookieName(request);
    const cookie = request.get("cookie")?.split(";").map((pair) => pair.trim()).find((pair) => pair.startsWith(`${cookieName}=`));
    const [owner, signature, extra] = cookie?.slice(cookieName.length + 1).split(".") ?? [];
    if (!isRecoveryRef(owner) || extra !== undefined || !signature || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return;
    if (timingSafeEqual(Buffer.from(signature), Buffer.from(sign(owner)))) return owner;
  }
  return {
    read,
    ensure(request: Request, response: Response) {
      const owner = read(request);
      if (owner) return owner;
      const id = randomUUID();
      response.cookie(recoveryCookieName(request), `${id}.${sign(id)}`, {
        httpOnly: true, sameSite: "strict", secure: request.secure, path: "/",
      });
      return id;
    },
  };
}

export function recoveryEvidence(evidence: unknown): Source[] {
  return Array.isArray(evidence) ? evidence.flatMap((entry): Source[] => (
    entry?.source === "repository" && typeof entry.ref === "string" ? [{ source: "repository", ref: entry.ref }] : []
  )) : [];
}

export function publishedRecovery(
  recovery: RunRecovery, answer: string, evidence: Source[], openui?: string,
): PublishedRecovery {
  return {
    question: recovery.question, content: recovery.content, answer, evidence,
    // Missing means a text answer. Null means the view outlived its replay window.
    openui: openui && Buffer.byteLength(openui) > 512 * 1024 ? null : openui,
  };
}

// Project once, before either live delivery or replay. SQL, parameters, rows,
// tool errors and repository excerpts stay out of the public progress stream.
export function progressReceipt(value: unknown) {
  const result = record(value);
  if (!result) return;
  const { code, blocked, ok, complete, rowCount, databaseCount, hitCount, warnings, tables, query, context, matches, citation, pathHints, truncated } = result;
  function excerpt(value: unknown) {
    const entry = record(value);
    if (!entry) return;
    return { path: entry.path, excerpt: typeof entry.excerpt === "string" && entry.excerpt.trim() ? "✓" : "" };
  }
  return {
    code, blocked, ok, complete, rowCount, truncated,
    databaseCount: typeof databaseCount === "number" && Number.isSafeInteger(databaseCount) && databaseCount >= 0 ? databaseCount : undefined,
    hitCount: typeof hitCount === "number" && Number.isSafeInteger(hitCount) && hitCount >= 0 ? hitCount : undefined,
    warnings: Array.isArray(warnings) && warnings.length ? [true] : undefined,
    tables: Array.isArray(tables) ? tables.map(() => null) : undefined,
    query: query === "" ? "" : undefined,
    context: context ? { available: record(context)?.available } : undefined,
    matches: Array.isArray(matches) ? matches.map(excerpt) : undefined,
    citation: excerpt(citation),
    pathHints: Array.isArray(pathHints) && pathHints.length ? [true] : undefined,
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
