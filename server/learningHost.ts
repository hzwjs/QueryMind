import type { ConversationStore, StoredRun } from "./conversationStore.ts";
import { positionOf } from "./conversationStore.ts";
import type { LearningWake } from "./learningContract.ts";
import type { LearningTask } from "./learningStore.ts";
import type { PiLearningEvent, PiLearningTrigger } from "./piLearning.ts";
import { ModelResponseFailure, PiLearningRunner } from "./piRunner.ts";
import { cancelPiLearningWait, inspectPiLearningRun, preparePiLearningRun, readPiLearningCall } from "./piStorage.ts";
import type { TurnArchive } from "./turnArchive.ts";

type ActiveResearch = {
  run: StoredRun;
  controller: AbortController;
  changed: Set<() => void>;
  activities: number;
  waitingForForeground: number;
  runner?: PiLearningRunner;
  stopping?: Promise<boolean>;
};

const maxTimerDelay = 2 ** 31 - 1;

function nativeTrigger(task: LearningTask): PiLearningTrigger {
  switch (task.trigger.kind) {
    case "idle": return { kind: "idle" };
    case "at":
      if (task.trigger.at === undefined) throw new Error("缺少研究时间。");
      return { kind: "time", at: task.trigger.at };
    case "connected":
    case "knowledge_changed": return { kind: "event", event: task.trigger.kind };
    default: throw new Error("学习决定没有唤醒条件。");
  }
}

function nativeEvent(wake: LearningWake, task: LearningTask): PiLearningEvent | undefined {
  if (wake.kind === "at") return undefined;
  if (wake.eventId === undefined || wake.kind !== task.trigger.kind) throw new Error("学习事件与安排不符。");
  const record = { occurredAt: wake.at, ref: String(wake.eventId) };
  if (wake.kind === "idle") return { kind: "idle", ...record };
  return { kind: "event", event: wake.kind, ...record,
    ...(wake.noteId === undefined ? {} : { noteId: wake.noteId }),
    ...(wake.version === undefined ? {} : { version: wake.version }),
  };
}

// The catalog records the choices the Agent made. This host hands Pi one
// authorized external opportunity and arbitrates access to foreground resources.
export class LearningHost {
  private readonly active = new Map<string, ActiveResearch>();
  private readonly prepared = new Set<string>();
  private foreground = 0;
  private booted = false;
  private closed = false;
  private draining = false;
  private dirty = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly store: ConversationStore, private readonly now = Date.now) {
    void this.store.ready.then(() => {
      if (!this.available) return;
      this.store.learning.event("connected");
      this.booted = true;
      this.settleForeground();
      this.kick();
    }).catch(() => this.reportFailure());
  }

  private get available() {
    return !this.closed && !this.store.isClosed && this.store.hasCurrentAccess();
  }

  enterForeground() {
    this.foreground++;
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.foreground !== 0 || !this.available) return;
      this.settleForeground();
      this.kick();
    };
  }

  private settleForeground() {
    if (!this.booted || this.foreground || !this.available) return;
    try {
      this.store.learning.settleForeground();
    } catch {
      this.reportFailure();
    }
  }

  control(owner: string, id: string, action: "pause" | "resume" | "cancel") {
    const task = this.store.learning.control(owner, id, action);
    if (!task) return;
    if (task.status === "canceling") this.stopActive(id);
    this.kick();
    return this.present(this.store.learning.item(task));
  }

  present<T extends { id: string }>(item: T): T & { yielding?: boolean } {
    const active = this.active.get(item.id);
    return active && active.waitingForForeground > 0 && this.foreground > 0
      ? { ...item, yielding: true } : item;
  }

  kick() {
    this.dirty = true;
    this.notify();
    if (!this.booted || this.draining || !this.available) return;
    this.draining = true;
    queueMicrotask(() => void this.drain().catch(() => this.reportFailure()));
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.notify();
  }

  private notify() {
    for (const activity of this.active.values()) {
      for (const accept of activity.changed) accept();
      activity.changed.clear();
    }
  }

  private async drain() {
    try {
      while (this.dirty && this.available) {
        this.dirty = false;
        if (this.timer) clearTimeout(this.timer);
        // Arm the earliest deadline before any asynchronous Pi inspection.
        // Otherwise this scan could cross a deadline it has already visited.
        const dueAt = this.store.learning.nextAt();
        if (dueAt !== undefined) {
          this.timer = setTimeout(() => this.kick(), Math.min(maxTimerDelay, Math.max(0, dueAt - this.now()))).unref();
        }
        for (const task of this.store.learning.pending()) {
          if (!this.available) break;
          try {
            await this.reconcile(task);
          } catch {
            if (!this.available || this.active.has(task.id)) continue;
            const current = this.store.learning.get(task.id);
            if (current?.run) this.store.finishLearning(current.run,
              current.status === "canceling" ? "stop_unconfirmed" : "failed", "learning_unavailable");
            else this.reportFailure();
          }
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private stopActive(id: string) {
    const active = this.active.get(id);
    if (!active) return;
    active.controller.abort();
    active.stopping ??= (active.runner?.cancel() ?? this.stopPrepared(active.run)).catch(() => false);
  }

  private async stopPrepared(run: StoredRun) {
    const file = this.store.file(run);
    const info = await inspectPiLearningRun(file, run.id);
    if (!info || info.state === "done" || info.state === "aborted" || info.state === "unanswered") return true;
    if (info.state === "waiting" || info.state === "ready") return cancelPiLearningWait(file, run.id, this.now);
    return false;
  }

  private reportFailure() {
    if (!this.closed && !this.store.isClosed) console.warn("学习调度暂不可用。");
  }

  private async reconcile(task: LearningTask) {
    const { id } = task;
    const valid = this.store.learning.authorized(id);
    if (!valid) this.store.learning.invalidate(id);
    if (this.active.has(id)) {
      if (!valid || task.status === "canceling") this.stopActive(id);
      return;
    }
    if (!valid || task.status === "canceling") {
      if (task.run) {
        const confirmed = await this.stopPrepared(task.run);
        if (this.available) this.store.finishLearning(task.run, confirmed ? "canceled" : "stop_unconfirmed", valid ? undefined : "learning_unavailable");
      }
      this.prepared.delete(id);
      return;
    }
    if (task.status === "waiting") {
      const run = task.run ?? this.store.learning.reserve(id);
      if (!run) return;
      if (!this.prepared.has(id)) {
        await preparePiLearningRun(this.store.file(run), run.id, nativeTrigger(task), this.now);
        this.prepared.add(id);
      }
      if (this.foreground || !this.available) return;
      const wake = this.store.learning.next(id);
      if (!wake) return;
      const started = this.store.learning.start(id, wake);
      if (started) this.launch(task, started, wake);
      return;
    }
    const run = task.run;
    if (!run || task.status === "paused") return;
    const info = await inspectPiLearningRun(this.store.file(run), run.id);
    if (!this.available) return;
    if (task.status === "pausing" && (info?.state === "done" || info?.state === "ready" || info?.state === "waiting")) {
      this.store.learning.confirmPause(id);
      return;
    }
    if (info?.state === "done") {
      this.launch(task, run, task.wake, info);
    } else if (task.status === "running" && task.wake && (!info || info.state === "waiting" || info.state === "ready")) {
      if (!this.foreground && this.store.learning.canRun(id)) this.launch(task, run, task.wake);
    } else {
      // A prior process owned the active tools. Replaying a pending context
      // with empty ephemeral read slots could resend a query or lose evidence.
      this.store.finishLearning(run, "interrupted", "learning_interrupted");
    }
  }

  private launch(
    task: LearningTask,
    run: StoredRun,
    wake: LearningWake | undefined,
    done?: Extract<NonNullable<Awaited<ReturnType<typeof inspectPiLearningRun>>>, { state: "done" }>,
  ) {
    if (this.active.has(task.id) || !this.store.learning.canRun(task.id)) return;
    this.prepared.delete(task.id);
    const activity: ActiveResearch = { run, controller: new AbortController(), changed: new Set(),
      activities: 0, waitingForForeground: 0 };
    this.active.set(task.id, activity);
    void this.research(task, run, activity, wake, done).catch(() => undefined);
  }

  private async research(
    task: LearningTask,
    run: StoredRun,
    activity: ActiveResearch,
    wake: LearningWake | undefined,
    done?: Extract<NonNullable<Awaited<ReturnType<typeof inspectPiLearningRun>>>, { state: "done" }>,
  ) {
    try {
      await this.permit(task.id, activity);
      if (done) {
        if (!run.submissionId) this.store.admitted(run, done.admission);
        await this.publish(task.id, activity, run, done.position, done.answer);
        return;
      }
      if (!wake) throw new Error("缺少研究事件。");
      const origin = this.store.learning.getRun(task.owner, task.originRunId);
      const position = origin && positionOf(origin);
      const call = origin && position && await readPiLearningCall(this.store.file(origin), position, task.callId);
      if (!call) throw new Error("学习安排的原始调用不可用。");
      await this.permit(task.id, activity);
      const runner = activity.runner = new PiLearningRunner(undefined, {
        file: this.store.file(run), runId: run.id, archive: this.archive(task.id, run, activity),
        call, trigger: nativeTrigger(task), now: this.now,
      });
      const running = runner.run(nativeEvent(wake, task), { onToolStart() {}, onToolResult() {} });
      const admission = runner.admitted().then((item) => {
        if (item && this.available && !activity.controller.signal.aborted) this.store.admitted(run, item);
      });
      const [output] = await Promise.all([running, admission]);
      const end = runner.position();
      if (!end || output.status !== "ready") throw new Error("研究未取得正式完成回执。");
      await this.publish(task.id, activity, run, end, runner.originalAnswer ?? output.answer);
    } catch (error) {
      if (!this.available) return;
      const canceled = activity.controller.signal.aborted || this.store.learning.get(task.id)?.status === "canceling";
      if (canceled) {
        this.stopActive(task.id);
        const stopped = await activity.stopping;
        if (this.available) this.store.finishLearning(run, stopped ? "canceled" : "stop_unconfirmed");
      } else {
        this.store.finishLearning(run, "failed", error instanceof ModelResponseFailure ? error.code : "learning_failed");
      }
    } finally {
      try {
        await activity.runner?.close();
      } finally {
        this.active.delete(task.id);
        this.kick();
      }
    }
  }

  private archive(id: string, run: StoredRun, activity: ActiveResearch): TurnArchive {
    const archive = this.store.archive(run);
    return {
      ...archive,
      checkAccess: () => {
        this.check(id, activity);
        archive.checkAccess?.();
      },
      waitForPermit: (signal) => this.permit(id, activity, signal),
      beginLearningActivity: () => {
        activity.activities++;
        return () => {
          if (--activity.activities === 0) this.confirmPause(id, activity);
        };
      },
    };
  }

  private async publish(
    id: string, activity: ActiveResearch, run: StoredRun,
    position: NonNullable<ReturnType<typeof positionOf>>, answer: string,
  ) {
    for (;;) {
      await this.permit(id, activity);
      if (this.foreground || !this.store.learning.canRun(id)) continue;
      if (!this.store.publishLearning(run, position, answer)) throw new Error("学习结果无法发布。");
      return;
    }
  }

  private check(id: string, activity: ActiveResearch) {
    activity.controller.signal.throwIfAborted();
    if (!this.available) throw new Error("学习授权已变化。");
    if (!this.store.learning.authorized(id)) {
      this.store.learning.invalidate(id);
      this.stopActive(id);
      throw new Error("学习授权已变化。");
    }
  }

  private confirmPause(id: string, activity: ActiveResearch) {
    if (!activity.activities && this.available) this.store.learning.confirmPause(id);
  }

  private async permit(id: string, activity: ActiveResearch, request?: AbortSignal) {
    const signal = request ? AbortSignal.any([request, activity.controller.signal]) : activity.controller.signal;
    for (;;) {
      signal.throwIfAborted();
      this.check(id, activity);
      const status = this.store.learning.get(id)?.status;
      if (status === "running" && this.foreground === 0) return;
      if (status !== "running" && status !== "pausing" && status !== "paused") throw new Error("学习任务已结束。");
      if (status === "pausing") this.confirmPause(id, activity);
      const foreground = this.foreground > 0;
      if (foreground) activity.waitingForForeground++;
      try {
        await new Promise<void>((resolve, reject) => {
          const stop = () => { activity.changed.delete(change); reject(signal.reason); };
          const change = () => { signal.removeEventListener("abort", stop); resolve(); };
          activity.changed.add(change);
          signal.addEventListener("abort", stop, { once: true });
        });
      } finally {
        if (foreground) activity.waitingForForeground--;
      }
    }
  }
}
