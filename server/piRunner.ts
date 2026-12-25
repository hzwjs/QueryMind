import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { resolve } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import {
  createRegistry, Harness, MemoryStorage,
  type AgentChange, type Conversation, type ConversationId, type EntryId, type Storage, type Submission,
} from "@earendil-works/pi-durable";
import { fixtureProvider } from "../scripts/fixture-agent.ts";
import { guardProviderRequestBytes } from "./agentRead.ts";
import { magpieProvider } from "./magpieProvider.ts";
import { piLearningExtension, type PiLearningEvent } from "./piLearning.ts";
import {
  admitPiInput, admitPiLearning, assistantAnswer, cancelPiLearningWait,
  type PiAdmission, type PiDurableOptions, type PiLearningOptions, type PiPosition, type PiRuntime,
} from "./piStorage.ts";
import { createQueryMindExtension, TurnTools, type RunCallbacks } from "./piTools.ts";
import type { TurnOutput } from "./types.ts";
import type { PiUserInput } from "./userInput.ts";

export type PiBranch = { release(): void };

type BranchPoint = { session: PiSession; conversation: Conversation; answer: EntryId }
  | { file: string; position: PiPosition };
const branchPoints = new WeakMap<PiBranch, BranchPoint>();

// The memory adapter supports transient callers that lack a durable directory.
class PiSession {
  readonly ready = openRuntime(new MemoryStorage());
  private references = 0;

  retain(): () => Promise<void> {
    this.references++;
    return async () => {
      if (--this.references === 0) {
        const runtime = await this.ready.catch(() => undefined);
        await runtime?.harness.close(BACKGROUND_CONTEXT);
      }
    };
  }
}

async function openRuntime(storage: Storage, enterprise = false, learning?: { now: () => number; role?: "observer" }): Promise<PiRuntime> {
  const active = new Map<ConversationId, TurnTools>();
  const verify = (signal?: AbortSignal) => {
    if (learning) return Promise.all([...active.values()].map((tools) => tools.reads.waitForPermit(signal))).then(() => {});
    for (const tools of active.values()) tools.reads.checkAccess();
  };
  const guard = <T extends Parameters<typeof guardProviderRequestBytes>[0]>(provider: T) =>
    guardProviderRequestBytes(provider, verify, learning ? { learning: true } : undefined);
  const models = createModels();
  let agent: AgentChange;
  if (process.env.QUERYMIND_MODE === "fixture") {
    const provider = fixtureProvider();
    models.setProvider(guard(provider));
    agent = { model: { provider: provider.id, modelId: provider.getModels()[0]!.id } };
  } else if (process.env.QUERYMIND_LLM === "deepseek") {
    models.setProvider(guard(deepseekProvider()));
    agent = { model: { provider: "deepseek", modelId: process.env.DEEPSEEK_MODEL ?? "deepseek-chat" } };
  } else if (process.env.QUERYMIND_LLM === "openai") {
    models.setProvider(guard(openaiProvider()));
    agent = { model: { provider: "openai", modelId: process.env.OPENAI_MODEL ?? "gpt-4o-mini" } };
  } else if (process.env.QUERYMIND_LLM === "magpie") {
    const provider = magpieProvider();
    models.setProvider(guard(provider));
    agent = {
      model: { provider: provider.id, modelId: provider.getModels()[0]!.id },
      thinkingLevel: magpieThinkingLevel(),
    };
  } else {
    throw new Error("需要配置 QUERYMIND_LLM。");
  }
  const registry = createRegistry();
  const mode = enterprise ? "enterprise" : storage instanceof MemoryStorage ? "memory" : "durable";
  registry.install(createQueryMindExtension(active, mode, learning?.role === "observer"
    ? { learning: "background", role: "observer" }
    : learning ? { learning: "background" }
    : mode === "memory" ? undefined : { learning: "foreground" }));
  if (learning && learning.role !== "observer") registry.install(piLearningExtension);
  const harness = await Harness.open(storage, { models, registry, now: learning?.now }, BACKGROUND_CONTEXT);
  return { harness, agent: { ...agent, thinkingLevel: agent.thinkingLevel ?? null }, active };
}

export class ModelResponseFailure extends Error {
  constructor(readonly code: "model_response_failed" | "model_request_too_large" | "model_output_limit" | "model_rate_limited" = "model_response_failed") {
    super("模型调用失败。");
  }
}

export class PiRunner {
  private readonly tools: TurnTools;
  private admission?: Promise<Submission | undefined>;
  private durableAdmission?: PiAdmission;
  private session?: PiSession;
  private releaseSession?: () => Promise<void>;
  private conversation?: Conversation;
  private answer?: EntryId;
  private rawAnswer?: string;
  private stopping?: Promise<boolean>;
  private closing?: Promise<void>;

  constructor(repositoryRoot?: string, private readonly durable?: PiDurableOptions) {
    this.tools = new TurnTools(repositoryRoot, durable?.archive);
  }

  get originalAnswer() {
    return this.rawAnswer;
  }

  async run(question: PiUserInput, callbacks: RunCallbacks, parent?: PiBranch): Promise<TurnOutput> {
    if (this.admission || this.closing) throw new Error("该运行已使用。");
    this.tools.start(callbacks);
    this.admission = this.admit(question, parent);
    const submission = await this.admission;
    if (!submission || this.stopping) return this.tools.failed();
    const settled = await submission.wait(BACKGROUND_CONTEXT).catch((error) => {
      if (this.tools.reads.requestTooLarge) throw new ModelResponseFailure("model_request_too_large");
      throw error;
    });
    if (this.stopping) return this.tools.failed();
    if (settled.status !== "done" || settled.type !== "input") {
      if (this.tools.reads.requestTooLarge) throw new ModelResponseFailure("model_request_too_large");
      if (settled.reason === "model_error" && this.tools.reads.responseStatus === 429) {
        throw new ModelResponseFailure("model_rate_limited");
      }
      if (settled.reason === "model_error" || settled.reason === "no_model") throw new ModelResponseFailure();
      return this.tools.failed();
    }
    const { items: [entry] } = await this.conversation!.entries(
      { minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, BACKGROUND_CONTEXT,
    );
    if (this.stopping) return this.tools.failed();
    const answer = assistantAnswer(entry);
    if (answer?.limited) throw new ModelResponseFailure("model_output_limit");
    this.rawAnswer = answer?.text ?? "";
    const output = this.tools.complete(this.rawAnswer.trim());
    if (output.status === "ready") {
      this.answer = settled.answer;
      callbacks.onState?.("completed", {});
    }
    return output;
  }

  branch(): PiBranch {
    if (!this.answer || this.closing || this.stopping) throw new Error("该运行没有可续接的回答。");
    const position = this.position();
    if (this.durable && position) {
      const branch: PiBranch = { release: () => { branchPoints.delete(branch); } };
      branchPoints.set(branch, { file: resolve(this.durable.file), position });
      return branch;
    }
    const session = this.session!;
    const release = session.retain();
    const branch: PiBranch = {
      release() {
        if (branchPoints.delete(branch)) void release().catch(() => undefined);
      },
    };
    branchPoints.set(branch, { session, conversation: this.conversation!, answer: this.answer });
    return branch;
  }

  async admitted(): Promise<PiAdmission | undefined> {
    await this.admission;
    return this.durableAdmission;
  }

  position(): PiPosition | undefined {
    if (!this.durableAdmission || !this.answer || this.stopping) return undefined;
    return { ...this.durableAdmission, answerId: String(this.answer) };
  }

  cancel(): Promise<boolean> {
    return this.stopping ??= this.stop();
  }

  close(): Promise<void> {
    return this.closing ??= this.dispose();
  }

  private async admit(question: PiUserInput, parent?: PiBranch): Promise<Submission | undefined> {
    if (this.stopping) return;
    const point = parent ? branchPoints.get(parent) : undefined;
    if (parent && !point) throw new Error("上轮回答已过期。");
    if (this.durable) {
      const options = this.durable;
      if (point && (!("file" in point) || point.file !== resolve(options.file))) throw new Error("上轮回答位置不匹配。");
      const accepted = await admitPiInput({ ...options, parent: options.parent ?? point?.position },
        question, this.tools, (storage) => openRuntime(storage, options.archive?.knowledge?.mode === "enterprise",
          options.role ? { now: Date.now, role: options.role } : undefined),
        () => Boolean(this.stopping));
      if (!accepted) return undefined;
      this.conversation = accepted.conversation;
      this.durableAdmission = accepted.admission;
      this.releaseSession = accepted.release;
      return accepted.submission;
    }
    if (point && !("session" in point)) throw new Error("持久会话需要会话目录。");
    const session = this.session = point?.session ?? new PiSession();
    this.releaseSession = session.retain();
    const { harness, agent, active } = await session.ready;
    if (this.stopping) return;
    const conversation = this.conversation = point
      ? await point.conversation.fork(point.answer, { ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT)
      : await harness.root(BACKGROUND_CONTEXT, { agent });
    if (this.stopping) return;
    active.set(conversation.id, this.tools);
    return conversation.submit({ type: "input", content: question, whenBusy: "reject" }, BACKGROUND_CONTEXT);
  }

  private async stop(): Promise<boolean> {
    const dbx = this.tools.cancel().catch(() => false);
    // Admission may be in flight. Abort the conversation only once its input
    // cannot be placed after the abort.
    const pi = this.admission?.then((submission) => {
      if (!submission) return true;
      return this.conversation!.abort(BACKGROUND_CONTEXT).then(() => true, () => false);
    }, () => false) ?? true;
    const [dbxStopped, piStopped] = await Promise.all([dbx, pi]);
    return dbxStopped && piStopped;
  }

  private async dispose(): Promise<void> {
    await this.admission?.catch(() => undefined);
    await this.stopping;
    if (this.conversation && this.session) (await this.session.ready).active.delete(this.conversation.id);
    try {
      await this.tools.close();
    } finally {
      await this.releaseSession?.();
    }
  }
}

export class PiLearningRunner {
  private readonly tools: TurnTools;
  private admission?: ReturnType<typeof admitPiLearning>;
  private accepted?: NonNullable<Awaited<ReturnType<typeof admitPiLearning>>>;
  private answer?: EntryId;
  private rawAnswer?: string;
  private stopping?: Promise<boolean>;
  private closing?: Promise<void>;

  constructor(repositoryRoot: string | undefined, private readonly options: PiLearningOptions) {
    this.tools = new TurnTools(repositoryRoot, options.archive);
  }

  get originalAnswer() { return this.rawAnswer; }

  async run(event: PiLearningEvent | undefined, callbacks: RunCallbacks): Promise<TurnOutput> {
    if (this.admission || this.closing) throw new Error("该学习运行已使用。");
    if (this.stopping) return this.tools.failed();
    this.tools.start(callbacks);
    this.admission = admitPiLearning(this.options, event, this.tools,
      (storage) => openRuntime(storage, this.options.archive.knowledge?.mode === "enterprise",
        { now: this.options.now ?? Date.now }),
      () => Boolean(this.stopping || this.closing));
    const accepted = await this.admission;
    if (accepted) this.accepted = accepted;
    if (!accepted || this.stopping) return this.tools.failed();
    const settled = await accepted.submission.wait(BACKGROUND_CONTEXT).catch((error) => {
      if (this.tools.reads.requestTooLarge) throw new ModelResponseFailure("model_request_too_large");
      throw error;
    });
    if (this.stopping) return this.tools.failed();
    if (settled.status !== "done" || settled.type !== "continue") {
      if (this.tools.reads.requestTooLarge) throw new ModelResponseFailure("model_request_too_large");
      if (settled.reason === "model_error" && this.tools.reads.responseStatus === 429) {
        throw new ModelResponseFailure("model_rate_limited");
      }
      if (settled.reason === "model_error" || settled.reason === "no_model") throw new ModelResponseFailure();
      return this.tools.failed();
    }
    const { items: [entry] } = await accepted.conversation.entries(
      { minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, BACKGROUND_CONTEXT,
    );
    if (this.stopping) return this.tools.failed();
    const answer = assistantAnswer(entry);
    if (answer?.limited) throw new ModelResponseFailure("model_output_limit");
    this.rawAnswer = answer?.text ?? "";
    const output = this.tools.complete(this.rawAnswer.trim());
    if (output.status === "ready") {
      this.answer = settled.answer;
      callbacks.onState?.("completed", {});
    }
    return output;
  }

  async admitted(): Promise<PiAdmission | undefined> {
    return (await this.admission)?.admission;
  }

  position(): PiPosition | undefined {
    if (!this.accepted || !this.answer || this.stopping) return undefined;
    return { ...this.accepted.admission, answerId: String(this.answer) };
  }

  cancel(): Promise<boolean> {
    return this.stopping ??= this.stop();
  }

  close(): Promise<void> {
    return this.closing ??= this.dispose();
  }

  private async stop() {
    const dbx = this.tools.cancel().catch(() => false);
    const pi = (async () => {
      const accepted = await this.admission;
      if (accepted) {
        await accepted.conversation.abort(BACKGROUND_CONTEXT);
        return true;
      }
      return cancelPiLearningWait(this.options.file, this.options.runId, this.options.now);
    })().catch(() => false);
    const [piStopped, dbxStopped] = await Promise.all([pi, dbx]);
    return piStopped && dbxStopped;
  }

  private async dispose() {
    const accepted = await this.admission?.catch(() => undefined);
    await this.stopping;
    try {
      await this.tools.close();
    } finally {
      await accepted?.release();
    }
  }
}

function magpieThinkingLevel(): "low" | "medium" | "high" | undefined {
  const level = process.env.MAGPIE_THINKING_LEVEL?.trim();
  if (!level) return undefined;
  if (level === "low" || level === "medium" || level === "high") return level;
  throw new Error("MAGPIE_THINKING_LEVEL 须为 low、medium 或 high。");
}
