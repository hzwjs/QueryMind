import type { ConversationStore, StoredRun } from "./conversationStore.ts";
import { PiRunner } from "./piRunner.ts";
import type { ObserverTask } from "./observerStore.ts";

type ActiveObserver = {
  run: StoredRun;
  runner: PiRunner;
  stopping?: Promise<boolean>;
};

const observerQuestion = [
  "请审阅委托会话的获准原件。",
  "你是观察者 Agent，只判断是否存在适合跨会话复用的知识。",
  "有来源且值得复用时调用 knowledge_write，来源必须使用 memory_read 目录中的原件 ref。",
  "不查询业务数据库，不执行 SQL，不校验结果，不渲染视图。没有可沉淀内容时结束本轮。",
].join("\n");

export class ObserverHost {
  private readonly active = new Map<string, ActiveObserver>();
  private foreground = 0;
  private booted = false;
  private closed = false;
  private draining = false;
  private dirty = false;

  constructor(private readonly store: ConversationStore) {
    void this.store.ready.then(() => {
      if (!this.available) return;
      this.booted = true;
      this.kick();
    }).catch(() => undefined);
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
      if (--this.foreground === 0) this.kick();
    };
  }

  enqueue(source: StoredRun) {
    if (!this.available) return;
    void this.store.queueObserver(source).then(() => this.kick()).catch(() => undefined);
  }

  kick() {
    this.dirty = true;
    if (!this.booted || this.draining || !this.available || this.foreground) return;
    this.draining = true;
    queueMicrotask(() => void this.drain().catch(() => undefined));
  }

  close() {
    this.closed = true;
    for (const active of this.active.values()) {
      active.stopping ??= active.runner.cancel().catch(() => false);
    }
  }

  private async drain() {
    try {
      while (this.dirty && this.available && !this.foreground) {
        this.dirty = false;
        for (const task of this.store.observer.pending()) {
          if (!this.available || this.foreground) break;
          if (this.active.has(task.id)) continue;
          const started = task.status === "waiting" ? this.store.observer.start(task.id) : task;
          if (started?.run) this.launch(started);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private launch(task: ObserverTask) {
    const run = task.run;
    if (!run || this.active.has(task.id)) return;
    const runner = new PiRunner(undefined, {
      file: this.store.file(run), runId: run.id, requestId: task.id,
      archive: this.store.archive(run), role: "observer",
    });
    const active: ActiveObserver = { run, runner };
    this.active.set(task.id, active);
    void this.research(task, active).catch(() => undefined);
  }

  private async research(task: ObserverTask, active: ActiveObserver) {
    try {
      const running = active.runner.run(observerQuestion, { onToolStart() {}, onToolResult() {} });
      const admission = active.runner.admitted().then((item) => {
        if (item && this.available) this.store.admitted(active.run, item);
      });
      const [output] = await Promise.all([running, admission]);
      if (output.status !== "ready") throw new Error("观察任务没有完成回执。");
      const position = active.runner.position();
      if (!position || !this.store.publishObserver(active.run, position)) throw new Error("观察知识没有发布。");
    } catch {
      if (this.available) {
        this.store.finishObserver(active.run, "failed");
      }
    } finally {
      try {
        await active.runner.close();
      } finally {
        this.active.delete(task.id);
        this.kick();
      }
    }
  }
}
