import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import {
  AssistantEntry, defineDocFamily, defineExtension, defineSignal, defineTask,
  type Conversation, type ConversationId, type EntryRecord, type Harness, type SubmissionId, type TaskId,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

export const learningPlanTool = "learning_plan";

export type PiLearningTrigger =
  | { kind: "idle" }
  | { kind: "time"; at: number }
  | { kind: "event"; event: string };

export type PiLearningEvent =
  | { kind: "idle"; occurredAt: number; ref: string }
  | { kind: "event"; event: string; occurredAt: number; ref: string; noteId?: string; version?: number };

export type PiLearningWake = PiLearningEvent | { kind: "time"; at: number; occurredAt: number };

export type PiLearningCall = {
  conversationId: string;
  entryId: string;
  message: AssistantMessage & { content: [ToolCall] };
};

type WaitCheckpoint = { phase: "wait" } | { phase: "woken" };
type LearningLink = {
  conversationId: ConversationId;
  trigger: PiLearningTrigger;
  taskId: TaskId<PiLearningWake> | null;
  submissionId: SubmissionId | null;
  canceled: boolean;
};

const LearningLinks = defineDocFamily<LearningLink, LearningLink>({
  kind: "querymind.learning",
  version: 1,
  scope: "session",
  family: true,
  initial: (link) => link,
  checkpointWhen: () => true,
});

const Wake = defineSignal({
  name: "querymind.learning.wake",
  version: 1,
  schema: obj({
    kind: oneOf(["idle", "event"]),
    occurredAt: int(),
    ref: str({ minLength: 1 }),
    event: opt(str({ minLength: 1 })),
    noteId: opt(str({ minLength: 1 })),
    version: opt(int({ minimum: 1 })),
  }),
});
const signalKey = "wake";

function matches(trigger: PiLearningTrigger, wake: unknown): wake is PiLearningEvent {
  if (trigger.kind === "time" || !wake || typeof wake !== "object") return false;
  const candidate = wake as { kind?: unknown; occurredAt?: number; ref?: unknown; event?: unknown };
  if (!Number.isSafeInteger(candidate.occurredAt) || typeof candidate.ref !== "string" || !candidate.ref.trim()) return false;
  if (trigger.kind === "idle") return candidate.kind === "idle";
  return candidate.kind === "event" && candidate.event === trigger.event;
}

const LearningWait = defineTask<PiLearningTrigger, WaitCheckpoint, PiLearningWake>({
  name: "querymind.learning.wait",
  version: 1,
  initial: () => ({ phase: "wait" }),
  phases: {
    wait: (task, runtime, ctx) => task.input.kind === "time"
      ? runtime.sleepUntil(task.input.at, { phase: "woken" }, ctx)
      : runtime.commit(() => ({
        status: "sleeping", signals: [Wake.key(signalKey)], checkpoint: { phase: "woken" },
      }), ctx),
    woken: async ({ input, state }, runtime, ctx) => {
      if (input.kind === "time" && state.wake?.reason === "time") {
        const result: PiLearningWake = { kind: "time", at: input.at, occurredAt: runtime.now() };
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
        return;
      }
      const signal = await runtime.readSignal(Wake, signalKey, ctx);
      if (state.wake?.reason === "signal" && signal?.kind === "value" && matches(input, signal.value)) {
        const result = signal.value;
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), ctx);
        return;
      }
      await runtime.commit(() => ({
        status: "terminal", outcome: { status: "failed", error: { message: "无法确认学习任务的唤醒来源。" } },
      }), ctx);
    },
  },
  abort: (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

export const piLearningExtension = defineExtension({ name: "querymind.learning", tasks: [LearningWait] });

export function sameLearningTrigger(a: PiLearningTrigger, b: PiLearningTrigger) {
  if (a.kind === "time" || b.kind === "time") return a.kind === "time" && b.kind === "time" && a.at === b.at;
  if (a.kind === "event" || b.kind === "event") return a.kind === "event" && b.kind === "event" && a.event === b.event;
  return true;
}

export function projectLearningCall(entry: EntryRecord, callId: string): PiLearningCall | undefined {
  if (!AssistantEntry.is(entry)) return;
  const message = entry.model?.find((part) => part.role === "assistant");
  if (!message || message.stopReason !== "toolUse") return;
  const call = message.content.find((part): part is ToolCall =>
    part.type === "toolCall" && part.id === callId && part.name === learningPlanTool);
  if (!call) return;
  const { api, provider, model, timestamp } = message;
  return {
    entryId: String(entry.id),
    conversationId: String(entry.conversationId),
    message: {
      role: "assistant", api, provider, model, timestamp, stopReason: "toolUse",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      content: [{ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments }],
    },
  };
}

export function readLearningLink(harness: Harness, runId: string) {
  return harness.snapshot(LearningLinks, runId, context);
}

/** Store the host's scheduling projection and Pi's actual wait in one native commit. */
export async function prepareLearningWait(harness: Harness, conversation: Conversation, runId: string, trigger: PiLearningTrigger) {
  if (trigger.kind === "time" && !Number.isSafeInteger(trigger.at)) throw new Error("学习时间不可用。");
  if (trigger.kind === "event" && !trigger.event.trim()) throw new Error("学习事件不可用。");
  const seed: LearningLink = { conversationId: conversation.id, trigger, taskId: null, submissionId: null, canceled: false };
  const link = await conversation.commit(async (tx) => {
    const saved = await tx.doc(LearningLinks, runId, seed);
    if (saved.conversationId !== conversation.id || !sameLearningTrigger(saved.trigger, trigger)) {
      throw new Error("已保存的学习计划和当前请求不一致。");
    }
    saved.taskId ??= await tx.createTask(LearningWait, trigger, { ownership: { kind: "conversation" } });
    return { ...saved };
  }, context);
  if (link.submissionId !== null || link.canceled) return link;
  const taskId = link.taskId!;
  if (!await harness.getTask(taskId, context)) throw new Error("学习等待任务不可用。");
  const graph = await harness.watchTaskGraph(context);
  try {
    const parked = (node: (typeof graph.value)["tasks"][string] | undefined) =>
      node === undefined || node.state.status === "sleeping";
    if (!parked(graph.value.tasks[taskId])) {
      const done = Promise.withResolvers<void>();
      graph.start(async (update) => {
        if (update.kind === "failed") return done.reject(update.error);
        const node = update.value.tasks[taskId];
        if (node?.blocked) return done.reject(new Error("无法启动学习等待任务。"));
        if (parked(node)) done.resolve();
      });
      harness.resume();
      await Promise.race([done.promise, graph.closed.then(() => {
        throw new Error("学习等待任务未能停放。");
      })]);
    }
  } finally {
    await graph.stop();
  }
  return link;
}

export async function learningWaitState(harness: Harness, link: LearningLink) {
  if (link.canceled) return { state: "aborted" } as const;
  const task = link.taskId === null ? undefined : await harness.getTask(link.taskId, context);
  if (!task) return { state: "unavailable" } as const;
  if (task.state.status !== "terminal") return { state: "waiting" } as const;
  const result = task.state.outcome;
  if (result.status === "completed") return { state: "ready", wake: result.result } as const;
  if (result.status === "aborted") return { state: "aborted" } as const;
  return { state: "unavailable" } as const;
}

function wakeMatches(stored: PiLearningWake, presented?: PiLearningEvent) {
  if (!presented) return true;
  if (stored.kind === "time" || stored.kind !== presented.kind || stored.ref !== presented.ref ||
    stored.occurredAt !== presented.occurredAt) return false;
  if (stored.kind === "event" && presented.kind === "event") {
    return stored.event === presented.event && stored.noteId === presented.noteId && stored.version === presented.version;
  }
  return true;
}

/** The host supplies an authenticated event only after checking eligibility. */
export async function wakeLearningWait(
  harness: Harness, link: LearningLink, event: PiLearningEvent | undefined, now: () => number,
): Promise<PiLearningWake | undefined> {
  if (link.taskId === null || link.submissionId !== null || link.canceled) return;
  const task = await harness.getTask(link.taskId, context);
  if (!task) return;
  if (task.state.status === "terminal") {
    const { outcome } = task.state;
    return outcome.status === "completed" && wakeMatches(outcome.result, event) ? outcome.result : undefined;
  }
  const trigger = link.trigger;
  if (trigger.kind === "time") {
    if (event !== undefined || trigger.at > now()) return;
  } else {
    if (event === undefined || !matches(trigger, event)) return;
    const sent = await harness.signal(link.taskId, Wake, signalKey, event, context);
    if (sent !== "delivered" && sent !== "duplicate" && sent !== "closed") return;
  }
  const { state } = await harness.waitForTask(link.taskId, context);
  if (state.outcome.status === "completed" && wakeMatches(state.outcome.result, event)) return state.outcome.result;
}

export async function abortLearningWait(harness: Harness, runId: string) {
  const link = await readLearningLink(harness, runId);
  if (!link || link.submissionId !== null || link.taskId === null) return false;
  if (link.canceled) return true;
  const task = await harness.getTask(link.taskId, context);
  if (!task) return false;
  if (task.state.status !== "terminal") await harness.abortTask(link.taskId, context);
  const outcome = task.state.status === "terminal" ? task.state.outcome
    : (await harness.waitForTask(link.taskId, context)).state.outcome;
  if (outcome.status !== "completed" && outcome.status !== "aborted") return false;
  return harness.commit(async (tx) => {
    const saved = await tx.doc(LearningLinks, runId, link);
    if (saved.submissionId !== null) return false;
    saved.canceled = true;
    return true;
  }, context);
}

/**
 * Admit the model run, both transcript entries and the pointer in one native
 * commit. The only assistant content projected here is the actual plan call.
 */
export async function continueLearning(
  harness: Harness, conversation: Conversation, runId: string, link: LearningLink,
  call: PiLearningCall, wake: PiLearningWake, stopped: () => boolean,
) {
  if (stopped()) return;
  const submissionId = await conversation.commit(async (tx) => {
    if (stopped()) return;
    const saved = await tx.doc(LearningLinks, runId, link);
    if (saved.submissionId !== null) throw new Error("学习任务已有持久受理记录。");
    if (saved.canceled) return;
    const id = await conversation.admit(tx, { type: "continue", requestId: runId });
    await tx.appendEntry(conversation.id, {
      kind: "querymind.learning.plan",
      data: { conversationId: call.conversationId, entryId: call.entryId },
      model: [call.message],
    });
    const plan = call.message.content[0];
    await tx.appendEntry(conversation.id, {
      kind: "querymind.learning.wake",
      data: wake,
      model: [{
        role: "toolResult", toolCallId: plan.id, toolName: plan.name, isError: false,
        content: [{ type: "text", text: JSON.stringify({ status: "awake", wake }) }],
        timestamp: wake.occurredAt,
      }],
    });
    saved.submissionId = id;
    return id;
  }, context);
  return submissionId === undefined ? undefined : harness.submission(submissionId, context);
}
