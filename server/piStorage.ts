import { chmod, mkdir, open as openFile, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  createRegistry, defineDocFamily, GenerationTask, Harness, LiveDoc, ROOT_CONVERSATION_ID,
  type AgentChange, type Conversation, type ConversationId, type EntryId, type EntryRecord,
  type HarnessInspection, type Storage, type Submission, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  abortLearningWait, continueLearning, learningWaitState, piLearningExtension, prepareLearningWait,
  projectLearningCall, readLearningLink, sameLearningTrigger, wakeLearningWait,
  type PiLearningCall, type PiLearningEvent, type PiLearningTrigger, type PiLearningWake,
} from "./piLearning.ts";
import type { TurnArchive } from "./turnArchive.ts";
import type { TurnTools } from "./piTools.ts";
import { inputText, type PiUserInput } from "./userInput.ts";

export type PiAdmission = { conversationId: string; submissionId: string };
export type PiPosition = PiAdmission & { answerId: string };
export type PiTurn = { question: string; answer: string; content?: PiUserInput };
export type PiDurableOptions = {
  file: string;
  runId: string;
  requestId?: string;
  parent?: PiPosition;
  archive?: TurnArchive;
  role?: "observer";
};
export type PiLearningOptions = {
  file: string;
  runId: string;
  archive: TurnArchive;
  call: PiLearningCall;
  trigger: PiLearningTrigger;
  now?: () => number;
};

export type PiLearningInspection = { trigger: PiLearningTrigger } & (
  | { state: "waiting" | "aborted" | "unavailable" }
  | { state: "ready"; wake: PiLearningWake }
  | { state: "pending"; admission: PiAdmission }
  | { state: "unanswered"; admission: PiAdmission; reason: string }
  | { state: "done"; admission: PiAdmission; position: PiPosition; answer: string }
);

export type PiRunInspection = {
  conversationId: string;
  treeBusy: boolean;
  treeWritable: boolean;
  question?: string;
  content?: PiUserInput;
  reason?: string;
} & (
  | { state: "empty" }
  | { state: "pending" | "unanswered"; admission: PiAdmission }
  | { state: "done"; admission: PiAdmission; position: PiPosition; question: string; answer: string }
);

export class PiTreeUnavailable extends Error {
  constructor(message = "原会话存在状态待确认的运行，请在独立会话中重查。") {
    super(message);
  }
}

export class PiRunAlreadyAdmitted extends Error {
  constructor(readonly admission: PiAdmission) {
    super("该请求已有持久受理记录。");
  }
}

type RunLink = {
  conversationId: ConversationId;
  requestId: string;
  parent: PiPosition | null;
  submissionId: SubmissionId | null;
};

const RunLinks = defineDocFamily<RunLink, RunLink>({
  kind: "querymind.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (link) => link,
  checkpointWhen: () => true,
});

export type PiRuntime = { harness: Harness; agent: AgentChange; active: Map<ConversationId, TurnTools> };

type Tree = { queue: Promise<void>; users: number; writer?: PiRuntime };
const trees = new Map<string, Tree>();

// Serialize access to each file's writer and its active turn registry. Model
// and tool work uses Pi's own scheduler outside this lock.
async function inTree<T>(file: string, operation: (tree: Tree, path: string) => Promise<T>): Promise<T> {
  const path = resolve(file);
  let tree = trees.get(path);
  if (!tree) {
    tree = { queue: Promise.resolve(), users: 0 };
    trees.set(path, tree);
  }
  const previous = tree.queue;
  const next = Promise.withResolvers<void>();
  tree.queue = next.promise;
  tree.users++;
  await previous;
  try {
    return await operation(tree, path);
  } finally {
    next.resolve();
    if (--tree.users === 0 && !tree.writer) trees.delete(path);
  }
}

async function hasStorage(path: string): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) throw new PiTreeUnavailable("会话存储位置不可用。");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function openWriterStorage(path: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const file = await openFile(path, "wx", 0o600);
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await chmod(path, 0o600);
  return openNodeSqliteStorage(path);
}

async function closeIdleWriter(tree: Tree) {
  const writer = tree.writer;
  if (!writer || writer.active.size) return;
  try {
    await writer.harness.close(context);
  } finally {
    tree.writer = undefined;
  }
}

async function readTree<T>(tree: Tree, path: string, operation: (harness: Harness, writer?: PiRuntime) => Promise<T>) {
  if (tree.writer) return operation(tree.writer.harness, tree.writer);
  if (!await hasStorage(path)) return undefined;
  const storage = await openNodeSqliteStorage(path);
  let harness: Harness | undefined;
  try {
    harness = await Harness.open(storage, { readOnly: true, models: createModels(), registry: createRegistry() }, context);
    return await operation(harness);
  } finally {
    await (harness ?? storage).close(context);
  }
}

function writable(inspection: HarnessInspection, writer?: PiRuntime) {
  // A pending task is trusted only while the live process owns its scoped
  // tools. An inspection after reopen never supplies those scopes.
  return inspection.tasks.every(({ record }) => writer?.active.has(record.conversationId))
    && inspection.submissions.every(({ conversationId }) => writer?.active.has(conversationId));
}

export async function assertPiTreeWritable(file: string) {
  return inTree(file, (tree, path) => readTree(tree, path, async (harness, writer) => {
    if (!writable(await harness.inspect(context), writer)) throw new PiTreeUnavailable();
  }));
}

function piId<T extends number>(value: string): T | undefined {
  const parsed = Number(value);
  return parsed > 0 && Number.isSafeInteger(parsed) && String(parsed) === value ? parsed as T : undefined;
}

function admissionOf(conversationId: ConversationId, submissionId: SubmissionId): PiAdmission {
  return { conversationId: String(conversationId), submissionId: String(submissionId) };
}

function sameParent(left: PiPosition | null, right: PiPosition | undefined) {
  if (!left || !right) return !left && !right;
  return left.conversationId === right.conversationId && left.submissionId === right.submissionId
    && left.answerId === right.answerId;
}

async function entryAt(conversation: Conversation, id: EntryId) {
  const { items: [entry] } = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context);
  return entry?.conversationId === conversation.id ? entry : undefined;
}

function userText(entry: EntryRecord | undefined) {
  const content = entry?.model?.find((message) => message.role === "user")?.content;
  return content === undefined ? undefined : inputText(content);
}

function userContent(entry: EntryRecord | undefined) {
  return entry?.model?.find((message) => message.role === "user")?.content;
}

export function assistantAnswer(entry: EntryRecord | undefined) {
  const message = entry?.model?.find((part) => part.role === "assistant");
  if (!message) return;
  return {
    limited: message.stopReason === "length",
    text: message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(""),
  };
}

async function completedTurn(harness: Harness, position: PiPosition) {
  const conversationId = piId<ConversationId>(position.conversationId);
  const submissionId = piId<SubmissionId>(position.submissionId);
  if (conversationId === undefined || submissionId === undefined) return undefined;
  const submission = await (await harness.submission(submissionId, context))?.status(context);
  if (submission?.type !== "input" || submission.status !== "done" || submission.conversationId !== conversationId
    || String(submission.answer) !== position.answerId) return undefined;
  const conversation = await harness.conversation(conversationId, context);
  if (!conversation) return undefined;
  const entry = await entryAt(conversation, submission.entry);
  const question = userText(entry);
  const rawContent = userContent(entry);
  const content = typeof rawContent === "string" ? undefined : rawContent;
  const answer = assistantAnswer(await entryAt(conversation, submission.answer));
  if (question === undefined || !answer || answer.limited) return undefined;
  return { conversation, answerId: submission.answer, turn: {
    question, answer: answer.text, ...(content === undefined ? {} : { content }),
  } };
}

/** Only accepts positions already authorized by the conversation directory. */
export async function readPiTurns(file: string, positions: readonly PiPosition[]): Promise<(PiTurn | undefined)[]> {
  if (!positions.length) return [];
  return await inTree(file, (tree, path) => readTree(tree, path, async (harness) => {
    const turns: (PiTurn | undefined)[] = [];
    for (const position of positions) turns.push((await completedTurn(harness, position))?.turn);
    return turns;
  })) ?? positions.map(() => undefined);
}

async function completedLearningPosition(harness: Harness, position: PiPosition, inputAllowed = false) {
  const conversationId = piId<ConversationId>(position.conversationId);
  const submissionId = piId<SubmissionId>(position.submissionId);
  if (conversationId === undefined || submissionId === undefined) return;
  const submission = await (await harness.submission(submissionId, context))?.status(context);
  if ((submission?.type !== "continue" && (!inputAllowed || submission?.type !== "input")) ||
    submission.status !== "done" || submission.conversationId !== conversationId ||
    String(submission.answer) !== position.answerId) return;
  const conversation = await harness.conversation(conversationId, context);
  if (!conversation) return;
  const answer = assistantAnswer(await entryAt(conversation, submission.answer));
  if (!answer || answer.limited) return;
  const input = submission.type === "input" ? submission.entry : undefined;
  return { conversation, answer: answer.text, answerId: submission.answer, input };
}

/** The caller supplies only a position already cleared by the directory. */
export async function readPiLearningAnswer(file: string, position: PiPosition) {
  return inTree(file, (tree, path) => readTree(tree, path, async (harness) =>
    (await completedLearningPosition(harness, position))?.answer));
}

/** A projected call from this answer's actual Pi run, never from an unrelated branch or copied wake entry. */
export async function readPiLearningCall(file: string, position: PiPosition, callId: string) {
  if (!callId) return;
  return inTree(file, (tree, path) => readTree(tree, path, async (harness) => {
    const completed = await completedLearningPosition(harness, position, true);
    if (!completed) return;
    const { conversation, input, answerId } = completed;
    const query = { minEntryId: input, maxEntryId: answerId, order: "ascending" as const };
    let found: PiLearningCall | undefined;
    let cursor;
    do {
      const page = await conversation.entries(query, 128, cursor, context);
      for (const entry of page.items) {
        if (entry.conversationId !== conversation.id) continue;
        const call = projectLearningCall(entry, callId);
        if (!call) continue;
        if (found) return undefined;
        found = call;
      }
      cursor = page.next;
    } while (cursor !== undefined);
    return found;
  }));
}

async function inspectLearning(harness: Harness, runId: string): Promise<PiLearningInspection | undefined> {
  const link = await readLearningLink(harness, runId);
  if (!link) return;
  const trigger = link.trigger;
  if (link.submissionId === null) return { trigger, ...await learningWaitState(harness, link) };
  const admission = admissionOf(link.conversationId, link.submissionId);
  const submission = await (await harness.submission(link.submissionId, context))?.status(context);
  if (submission?.type !== "continue" || submission.requestId !== runId || submission.conversationId !== link.conversationId) {
    return { trigger, admission, state: "unanswered", reason: "admission_unavailable" };
  }
  if (submission.status === "unanswered") return { trigger, admission, state: "unanswered", reason: submission.reason };
  if (submission.status !== "done") return { trigger, admission, state: "pending" };
  const position = { ...admission, answerId: String(submission.answer) };
  const completed = await completedLearningPosition(harness, position);
  if (!completed) return { trigger, admission, state: "unanswered", reason: "answer_unavailable" };
  return { trigger, admission, position, state: "done", answer: completed.answer };
}

/** Read-only recovery path. It never enables Pi's scheduler. */
export function inspectPiLearningRun(file: string, runId: string) {
  return inTree(file, (tree, path) => readTree(tree, path, (harness) => inspectLearning(harness, runId)));
}

async function withWaitingHarness<T>(
  path: string, now: () => number, operation: (harness: Harness) => Promise<T>,
) {
  const storage = await openWriterStorage(path);
  let harness: Harness | undefined;
  try {
    const registry = createRegistry();
    registry.install(piLearningExtension);
    // The service opens this file at the next eligible wake. Pi stores and
    // evaluates the deadline, without an in-process timer per sleeping root.
    harness = await Harness.open(storage, { models: createModels(), registry, now, onWake: () => {} }, context);
    return await operation(harness);
  } finally {
    await (harness ?? storage).close(context);
  }
}

async function verifyLearningTree(harness: Harness, runId: string) {
  const link = await readLearningLink(harness, runId);
  const { tasks, submissions } = await harness.inspect(context);
  if (link?.submissionId != null || submissions.length ||
    tasks.some(({ record }) => record.id !== link?.taskId)) {
    throw new PiTreeUnavailable("学习会话已有活动或已受理的运行。");
  }
  if (!link) {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
    if (root && (await root.entries({}, 1, undefined, context)).items.length) {
      throw new PiTreeUnavailable("学习会话与已有会话不匹配。");
    }
  }
  return link;
}

export async function preparePiLearningRun(file: string, runId: string, trigger: PiLearningTrigger, now = Date.now) {
  return inTree(file, async (tree, path) => {
    if (tree.writer) {
      const result = await inspectLearning(tree.writer.harness, runId);
      if (!result || !sameLearningTrigger(result.trigger, trigger)) throw new PiTreeUnavailable("学习条件已变化。");
      return result;
    }
    return withWaitingHarness(path, now, async (harness) => {
      const inspected = await inspectLearning(harness, runId);
      if (inspected && !sameLearningTrigger(inspected.trigger, trigger)) throw new PiTreeUnavailable("学习条件已变化。");
      if (inspected && inspected.state !== "waiting") return inspected;
      await verifyLearningTree(harness, runId);
      const conversation = await harness.root(context);
      await prepareLearningWait(harness, conversation, runId, trigger);
      return inspectLearning(harness, runId);
    });
  });
}

export function cancelPiLearningWait(file: string, runId: string, now = Date.now) {
  return inTree(file, async (tree, path) => {
    if (tree.writer) return false;
    if (!await hasStorage(path)) return true;
    const inspected = await readTree(tree, path, (harness) => inspectLearning(harness, runId));
    if (!inspected) return true;
    if (inspected.state !== "waiting" && inspected.state !== "ready" && inspected.state !== "aborted") return false;
    return withWaitingHarness(path, now, (harness) => abortLearningWait(harness, runId));
  });
}

/** Bind capability tools before enabling the scheduler for this private root. */
export function admitPiLearning(
  options: PiLearningOptions, event: PiLearningEvent | undefined, tools: TurnTools,
  open: (storage: Storage) => Promise<PiRuntime>, stopped: () => boolean,
): Promise<AcceptedInput | undefined> {
  return inTree(options.file, async (tree, path) => {
    if (stopped()) return;
    if (tree.writer || !await hasStorage(path)) throw new PiTreeUnavailable("学习等待任务不可用。");
    // Opening this file with a full runtime may enable scheduling. Inspect
    // it read-only first and leave any previous submission to recovery.
    const prepared = await readTree(tree, path, (harness) => verifyLearningTree(harness, options.runId));
    if (!prepared || !sameLearningTrigger(prepared.trigger, options.trigger)) {
      throw new PiTreeUnavailable("学习条件已变化。");
    }
    if (prepared.canceled) return;
    if (stopped()) return;
    const storage = await openWriterStorage(path);
    try {
      tree.writer = await open(storage);
    } catch (error) {
      await storage.close(context).catch(() => undefined);
      throw error;
    }
    const writer = tree.writer;
    const { harness, agent, active } = writer;
    try {
      const link = await readLearningLink(harness, options.runId);
      if (!link) throw new PiTreeUnavailable("学习等待任务不可用。");
      const conversation = await harness.conversation(link.conversationId, context);
      if (!conversation || conversation.id !== ROOT_CONVERSATION_ID) throw new PiTreeUnavailable("学习会话不可用。");
      const wake = await wakeLearningWait(harness, link, event, options.now ?? Date.now);
      if (!wake || stopped()) return;
      await conversation.configure(agent, context);
      if (stopped()) return;
      active.set(conversation.id, tools);
      try {
        const submission = await continueLearning(harness, conversation, options.runId, link, options.call, wake, stopped);
        if (!submission) {
          active.delete(conversation.id);
          return;
        }
        return {
          conversation, submission, admission: admissionOf(conversation.id, submission.id),
          release: () => inTree(path, async (current) => {
            if (current.writer !== writer || writer.active.get(conversation.id) !== tools) return;
            writer.active.delete(conversation.id);
            await closeIdleWriter(current);
          }),
        };
      } catch (error) {
        active.delete(conversation.id);
        throw error;
      }
    } finally {
      await closeIdleWriter(tree);
    }
  });
}

export async function inspectPiRun(file: string, runId: string): Promise<PiRunInspection | undefined> {
  return inTree(file, (tree, path) => readTree(tree, path, async (harness, writer) => {
    const link = await harness.snapshot(RunLinks, runId, context);
    if (!link) return undefined;
    const inspection = await harness.inspect(context);
    const treeState = {
      conversationId: String(link.conversationId),
      treeBusy: Boolean(inspection.tasks.length || inspection.submissions.length),
      treeWritable: writable(inspection, writer),
    };
    if (link.submissionId === null) return { ...treeState, state: "empty" };
    const admission = admissionOf(link.conversationId, link.submissionId);
    const submission = await (await harness.submission(link.submissionId, context))?.status(context);
    const conversation = await harness.conversation(link.conversationId, context);
    if (!conversation || submission?.type !== "input" || submission.conversationId !== link.conversationId
      || submission.requestId !== link.requestId) {
      return { ...treeState, state: "unanswered", admission, reason: "admission_unavailable" };
    }
    const entry = submission.entry === undefined ? undefined : await entryAt(conversation, submission.entry);
    const question = userText(entry);
    const rawContent = userContent(entry);
    const content = typeof rawContent === "string" ? undefined : rawContent;
    if (submission.status === "unanswered") {
      return { ...treeState, state: "unanswered", admission, question, content, reason: submission.reason };
    }
    if (submission.status !== "done") return { ...treeState, state: "pending", admission, question, content };
    const position = { ...admission, answerId: String(submission.answer) };
    const answer = assistantAnswer(await entryAt(conversation, submission.answer));
    if (answer?.limited) return { ...treeState, state: "unanswered", admission, question, reason: "model_output_limit" };
    return question !== undefined && answer
      ? { ...treeState, state: "done", admission, position, question, content, answer: answer.text }
      : { ...treeState, state: "unanswered", admission, question, content, reason: "transcript_unavailable" };
  }));
}

async function interruptedGeneration(harness: Harness, runId: string, expected: PiAdmission): Promise<
  { state: "aborted" } | { state: "request"; taskId: TaskId; marked: boolean } | undefined
> {
  const link = await harness.snapshot(RunLinks, runId, context);
  if (link?.submissionId == null ||
      String(link.conversationId) !== expected.conversationId || String(link.submissionId) !== expected.submissionId) return;
  const inspection = await harness.inspect(context);
  if (inspection.scheduling !== "paused") return;
  const submission = await (await harness.submission(link.submissionId, context))?.status(context);
  if (submission?.type !== "input" || submission.conversationId !== link.conversationId ||
      submission.requestId !== link.requestId || submission.notify !== undefined) return;
  if (submission.status === "unanswered" && submission.reason === "aborted" && submission.entry !== undefined &&
      !inspection.tasks.length && !inspection.submissions.length) return { state: "aborted" };
  if (submission.status !== "placed" || inspection.submissions.length !== 1 ||
      inspection.submissions[0].id !== submission.id || inspection.tasks.length !== 1) return;

  const { record } = inspection.tasks[0];
  const { state } = record;
  const { name, version } = GenerationTask.definition;
  if (record.conversationId !== link.conversationId || record.kind !== name || record.version !== version ||
      record.owner !== undefined || record.background || record.abandonOnRestart ||
      (state.status !== "running" && state.status !== "pending")) return;
  const checkpoint = state.checkpoint;
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint) || checkpoint.phase !== "request") return;
  const live = await harness.snapshot(LiveDoc, link.conversationId, context);
  if (live?.run?.taskId !== record.id || live.run.inputs.length !== 1 || live.run.inputs[0] !== submission.id ||
      live.run.yield || live.generation?.deferred || live.tools?.length || live.nestedTools?.length || live.compactions?.length) return;
  return { state: "request", taskId: record.id, marked: record.abortRequested && record.abortReason === undefined };
}

/**
 * Close a known model-only request left by another process. The caller must
 * have reconciled the authorized run and verified that it never sent SQL.
 */
export async function interruptPiGeneration(file: string, runId: string, expected: PiAdmission): Promise<boolean> {
  return inTree(file, async (tree, path) => {
    if (tree.writer) return false;
    const before = await readTree(tree, path, (harness) => interruptedGeneration(harness, runId, expected));
    if (before?.state !== "request") return before?.state === "aborted";

    const storage = await openWriterStorage(path);
    let harness: Harness | undefined;
    try {
      // A new harness is paused. Its built-in abort handler needs neither
      // a provider nor a QueryMind tool and leaves the original input in Pi.
      harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
      const target = await interruptedGeneration(harness, runId, expected);
      if (target?.state !== "request" || target.taskId !== before.taskId) return target?.state === "aborted";
      if (!target.marked) await harness.abortTask(target.taskId, context);
      const marked = await interruptedGeneration(harness, runId, expected);
      if (marked?.state !== "request" || !marked.marked || marked.taskId !== target.taskId) {
        return marked?.state === "aborted";
      }
      // waitForTask enables scheduling. At this point the only live task is
      // already abort-marked, so generation cannot resume or spawn tools.
      await harness.waitForTask(marked.taskId, withAbortSignal(AbortSignal.timeout(5_000), context));
      const after = await harness.inspect(context);
      const id = piId<SubmissionId>(expected.submissionId)!;
      const submission = await (await harness.submission(id, context))?.status(context);
      return !after.tasks.length && !after.submissions.length && submission?.type === "input" &&
        submission.status === "unanswered" && submission.reason === "aborted";
    } finally {
      await (harness ?? storage).close(context);
    }
  });
}

type AcceptedInput = {
  conversation: Conversation;
  submission: Submission;
  admission: PiAdmission;
  release(): Promise<void>;
};

async function targetConversation(runtime: PiRuntime, options: PiDurableOptions, requestId: string) {
  const { harness, agent } = runtime;
  const link = await harness.snapshot(RunLinks, options.runId, context);
  if (link) {
    if (link.requestId !== requestId || !sameParent(link.parent, options.parent)) {
      throw new PiTreeUnavailable("持久受理记录与请求不匹配。");
    }
    if (link.submissionId !== null) throw new PiRunAlreadyAdmitted(admissionOf(link.conversationId, link.submissionId));
    const conversation = await harness.conversation(link.conversationId, context);
    if (!conversation) throw new PiTreeUnavailable("原请求的分支不存在。");
    await conversation.configure(agent, context);
    return { conversation, link };
  }

  const seed = (conversationId: ConversationId): RunLink => ({
    conversationId, requestId, parent: options.parent ?? null, submissionId: null,
  });
  const init = async (tx: Tx, id: ConversationId) => {
    await tx.doc(RunLinks, options.runId, seed(id));
  };
  if (options.parent) {
    const parent = await completedTurn(harness, options.parent);
    if (!parent) throw new PiTreeUnavailable("上轮回答位置不可用。");
    const conversation = await parent.conversation.fork(parent.answerId, { ownership: { kind: "ownerless" }, agent, init }, context);
    return { conversation, link: seed(conversation.id) };
  }
  if (await harness.conversation(ROOT_CONVERSATION_ID, context)) throw new PiTreeUnavailable("会话树已有根请求。");
  const conversation = await harness.root(context, { agent, init });
  return { conversation, link: seed(conversation.id) };
}

/** Enroll one active turn before asking Pi to run anything in this tree. */
export async function admitPiInput(
  options: PiDurableOptions, question: PiUserInput, tools: TurnTools,
  open: (storage: Storage) => Promise<PiRuntime>, stopped: () => boolean,
): Promise<AcceptedInput | undefined> {
  return inTree(options.file, async (tree, path) => {
    if (stopped()) return undefined;
    await readTree(tree, path, async (harness, writer) => {
      if (!writable(await harness.inspect(context), writer)) throw new PiTreeUnavailable();
    });
    if (stopped()) return undefined;
    if (!tree.writer) {
      if (options.parent && !await hasStorage(path)) throw new PiTreeUnavailable("上轮回答所在会话树不存在。");
      const storage = await openWriterStorage(path);
      try {
        tree.writer = await open(storage);
      } catch (error) {
        await storage.close(context).catch(() => undefined);
        throw error;
      }
    }

    const writer = tree.writer;
    try {
      if (stopped()) return undefined;
      const requestId = options.requestId ?? options.runId;
      const { conversation, link } = await targetConversation(writer, options, requestId);
      if (stopped()) return undefined;
      writer.active.set(conversation.id, tools);
      try {
        const submissionId = await writer.harness.commit(async (tx) => {
          if (stopped()) return undefined;
          const id = await conversation.admit(tx, { type: "input", content: question, requestId, whenBusy: "reject" });
          (await tx.doc(RunLinks, options.runId, link)).submissionId = id;
          return id;
        }, context);
        if (submissionId === undefined) {
          writer.active.delete(conversation.id);
          return undefined;
        }
        const submission = await writer.harness.submission(submissionId, context);
        if (!submission) throw new PiTreeUnavailable("持久提交不可用。");
        return {
          conversation, submission, admission: admissionOf(conversation.id, submissionId),
          release: () => inTree(path, async (current) => {
            if (current.writer !== writer || writer.active.get(conversation.id) !== tools) return;
            writer.active.delete(conversation.id);
            await closeIdleWriter(current);
          }),
        };
      } catch (error) {
        writer.active.delete(conversation.id);
        throw error;
      }
    } finally {
      await closeIdleWriter(tree);
    }
  });
}
