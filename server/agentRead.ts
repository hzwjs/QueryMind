import { randomUUID } from "node:crypto";
import type { Api, ApiStreamOptions, Message, Model, ProviderResponse, TranscriptContext } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { TaskId } from "@earendil-works/pi-durable";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { arr, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { historyText, type ReadAttempt, type ReadSource, type TurnArchive } from "./turnArchive.ts";

const textReadFields = {
  mode: opt(oneOf(["full", "range", "search", "info"])),
  start: opt(int({ minimum: 0, description: "起始 UTF-16 偏移量，包含起点。可用上一次的 next。" })),
  end: opt(int({ minimum: 0, description: "结束 UTF-16 偏移量，不包含终点。超出原文长度时读取到实际末尾。" })),
  query: opt(str({ minLength: 1, description: "search 使用区分大小写的原文关键词。" })),
};
const resultRowFields = {
  rowStart: opt(int({ minimum: 1, description: "结果起始行号，包含起点。" })),
  rowEnd: opt(int({ minimum: 1, description: "结果结束行号，包含终点。超出末行时返回到实际末行。" })),
};
export const readOptions = obj(textReadFields);
export const schemaReadOptions = obj({ ...textReadFields,
  columns: opt(arr(str(), { minItems: 1, description: "按真实列名筛选本次 Schema 的列。" })),
});
export const resultReadOptions = obj({ ...textReadFields, ...resultRowFields,
  columns: opt(arr(str(), { minItems: 1, description: "按真实名称选择和排列结果列。" })),
});
export const memoryReadOptions = obj({ ...textReadFields, ...resultRowFields,
  columns: opt(arr(str(), { minItems: 1, description: "按真实名称选择和排列已校验结果的列，或筛选 Schema 的列。" })),
});

export type ReadOptions = {
  mode?: "full" | "range" | "search" | "info";
  start?: number;
  end?: number;
  query?: string;
  rowStart?: number;
  rowEnd?: number;
  columns?: string[];
};

type Range = { start: number; end: number };
type ResultData = { columns: string[]; rows: unknown[][] };
type SchemaDocument = { heading: string; columns: { name: string; text: string }[]; keys: string[] };
export type ReadDocument = Omit<ReadSource, "id" | "toolCallId"> & { id?: string };
type Selection = { source: ReadSource; range: Range; info: boolean };
type ToolMessage = Extract<Message, { role: "toolResult" }>;
type Slot = {
  callId: string;
  name: string;
  placeholder: string;
  sourceId: string;
  dependencies?: string[];
  caption?: string;
  options?: ReadOptions;
  defaultRange?: Range;
  model?: Model<Api>;
};
type ReadMaterial = { source: ReadSource; dependencies: string[] };
type Candidate = { slot: Slot; latest: boolean; material?: ReadMaterial };
type Delivery = { slot: Slot; attempt: ReadAttempt; body: string; provider: string };
type Request = {
  candidates: Candidate[];
  deliveries: Delivery[];
};
type BodySlot = { candidate: Candidate; replace(body: string): void };
type Budget = {
  contextWindow: number;
  gatewayInputLimit?: number;
  responseReserve: number;
  inputLimit: number;
  maxRequestBytes?: number;
  tokens: number;
  bytes: number;
  basis: string;
};
type StringMetrics = { bytes: number; tokens: number };

export class AgentReadError extends Error {}

// Pi reports hook errors and continues. The provider callback is outside that
// boundary, so a rejected body never reaches transport or its retry loop.
export function guardProviderRequestBytes<TApi extends Api>(
  provider: Provider<TApi>,
  verify?: (signal?: AbortSignal) => void | Promise<void>,
  { learning = false } = {},
): Provider<TApi> {
  return {
    ...provider,
    stream<T extends TApi>(model: Model<T>, context: TranscriptContext, options?: ApiStreamOptions<T>) {
      const guarded = { ...options, ...guardHooks<T>(options, verify, learning) } as ApiStreamOptions<T>;
      return provider.stream(model, context, guarded);
    },
    streamSimple(model, context, options) {
      return provider.streamSimple(model, context, { ...options, ...guardHooks(options, verify, learning) });
    },
  };
}

// A writer can serve sibling Pi branches concurrently. Bind a generation
// to the turn whose hook handled this exact payload. Compaction has no such
// hook, so the writer-wide access check remains the fallback.
const payloadOwners = new WeakMap<object, AgentRead>();

function guardHooks<TApi extends Api>(options?: {
  signal?: AbortSignal;
  fetch?: typeof fetch;
  onPayload?: (payload: unknown, model: Model<TApi>) => unknown;
  onResponse?: (response: ProviderResponse, model: Model<TApi>) => void | Promise<void>;
}, verify?: (signal?: AbortSignal) => void | Promise<void>, learning = false) {
  let owner: AgentRead | undefined;
  const permit = async () => {
    options?.signal?.throwIfAborted();
    if (owner) {
      if (learning) await owner.waitForPermit(options?.signal);
      else owner.checkAccess();
    } else {
      await verify?.(options?.signal);
    }
    options?.signal?.throwIfAborted();
  };
  return {
    async onPayload(payload: unknown, model: Model<TApi>) {
      const replacement = await options?.onPayload?.(payload, model);
      if (payload && typeof payload === "object") {
        owner = payloadOwners.get(payload);
        payloadOwners.delete(payload);
      }
      await permit();
      if (exceedsRequestBytes(model.inputLimits?.maxRequestBytes, replacement === undefined ? payload : replacement)) {
        throw new AgentReadError("请求超过服务声明的字节上限，本次内容未发送。");
      }
      return replacement;
    },
    // The OpenAI-compatible client can retry an already prepared body without
    // invoking onPayload again. Check the gate at each HTTP attempt.
    ...(learning && { fetch: (async (input, init) => {
      await permit();
      init?.signal?.throwIfAborted();
      return (options?.fetch ?? globalThis.fetch)(input, init);
    }) satisfies typeof fetch }),
    onResponse(response: ProviderResponse, model: Model<TApi>) {
      // Retain only the status. Headers and provider errors can be sensitive.
      if (owner) owner.responseStatus = response.status;
      return options?.onResponse?.(response, model);
    },
  };
}

function exceedsRequestBytes(maxBytes: number | undefined, payload: unknown) {
  return maxBytes !== undefined && Buffer.byteLength(JSON.stringify(payload) ?? "") > maxBytes;
}

export class AgentRead {
  private readonly local = new Map<string, ReadSource>();
  private readonly slots = new Map<string, Slot>();
  private readonly requests = new Map<TaskId, Request>();
  private readonly delivered = new Map<Slot, Delivery>();
  private oversizedRequest = false;
  responseStatus?: number;

  constructor(private readonly archive?: TurnArchive) {}

  checkAccess() {
    this.archive?.checkAccess?.();
  }

  async waitForPermit(signal?: AbortSignal) {
    await this.archive?.waitForPermit?.(signal);
    signal?.throwIfAborted();
    this.checkAccess();
  }

  get requestTooLarge() {
    return this.oversizedRequest;
  }

  async save(callId: string, document: ReadDocument): Promise<ReadSource> {
    // A tool that issued an immutable result or execution ID already
    // has an identity for this source. Selections have their own IDs.
    const source = { ...document, id: document.id ?? randomUUID(), toolCallId: callId };
    if (this.archive) await this.archive.saveReadSource(source);
    else this.local.set(source.id, source);
    return source;
  }

  async get(id: string): Promise<ReadSource | undefined> {
    return (await this.materialReader()(id))?.source;
  }

  private materialReader() {
    const loaded = new Map<string, Promise<ReadMaterial | undefined>>();
    const read = (id: string) => {
      let material = loaded.get(id);
      if (!material) {
        material = this.readMaterial(id, read);
        loaded.set(id, material);
      }
      return material;
    };
    return read;
  }

  private async readMaterial(id: string, read: (id: string) => Promise<ReadMaterial | undefined>): Promise<ReadMaterial | undefined> {
    const source = this.archive ? await this.archive.readSource(id) : this.local.get(id);
    if (!source) return undefined;
    const dependencies = [id];
    const data = object(source.data);
    if (source.kind === "memory_catalog" && Array.isArray(data?.catalogRefs)) {
      const available = await this.archive?.listSourceInfo?.();
      if (!available) return undefined;
      const entries = new Map(available.map((entry) => [entry.ref, entry]));
      const lines = [];
      for (const ref of data.catalogRefs) {
        if (typeof ref !== "string" || !entries.has(ref)) return undefined;
        dependencies.push(ref);
        lines.push(JSON.stringify(entries.get(ref)));
      }
      source.text = lines.join("\n");
    }
    const parent = data?.parentRef;
    if (typeof parent === "string") {
      const material = await read(parent);
      if (!material) return undefined;
      dependencies.push(...material.dependencies);
      if (source.kind === "memory_selection" && Array.isArray(data?.lineRanges)) {
        source.text = lineSelection(material.source.text, data.lineRanges as Range[]);
      }
    }
    const previous = source.previousDelivery;
    if (previous && previous.end < source.text.length) previous.next = previous.end;
    if (Array.isArray(data?.parentRefs)) {
      const refs = data.parentRefs.filter((ref): ref is string => typeof ref === "string");
      if (refs.length !== data.parentRefs.length) return undefined;
      if (this.archive?.isHistoryVisible) {
        if (!this.archive.isHistoryVisible(refs)) return undefined;
        dependencies.push(...refs);
      } else {
        for (const ref of refs) {
          const material = await read(ref);
          if (!material) return undefined;
          dependencies.push(...material.dependencies);
        }
      }
    }
    return { source, dependencies };
  }

  async catalog(): Promise<ReadDocument> {
    const history = this.archive?.listSourceInfo ? await this.archive.listSourceInfo()
      : (this.archive ? await this.archive.listHistory() : [...this.local.values()]).map(sourceInfo);
    const sources = history.filter(({ kind }) => kind !== "memory_catalog" && kind !== "memory_selection");
    return {
      kind: "memory_catalog", completeness: "complete",
      text: sources.map((source) => JSON.stringify(source)).join("\n"),
      ...(this.archive?.listSourceInfo ? { data: { catalogRefs: sources.map(({ ref }) => ref) } } : {}),
    };
  }

  async history(): Promise<ReadDocument> {
    const sources = (await this.archive?.listHistory(true) ?? []).filter(({ kind }) => kind === "user" || kind === "assistant");
    return {
      kind: "memory_selection", completeness: sources.some(({ completeness }) => completeness === "partial")
        ? "partial" : sources.length > 0 && sources.every(({ completeness }) => completeness === "complete") ? "complete" : "unknown",
      text: historyText(sources),
      data: { parentRefs: sources.map(({ id }) => id), metadata: { messages: sources.length } },
    };
  }

  async offer(
    callId: string, name: string, source: ReadSource, options: ReadOptions | undefined,
    model: Model<Api> | undefined, caption?: string, defaultRange?: Range,
  ) {
    const selection = await this.select(callId, source, options, defaultRange);
    const { range, info } = selection;
    const receipt = {
      ...sourceInfo(selection.source), caption, selected: range, info,
      read: "memory_read 可按 ref 读取全文、范围或关键词。mode=info 仅查看规模。",
    };
    const token = randomUUID();
    const placeholder = JSON.stringify({ ...receipt, receipt: token });
    this.slots.set(token, {
      callId, name, placeholder, sourceId: selection.source.id, model, caption,
      options: { mode: info ? "info" : "range" }, defaultRange: range,
    });
    return { token, placeholder };
  }

  async beforeRequest(taskId: TaskId, messages: readonly Message[], resolveModel: (provider: string, id: string) => Model<Api> | undefined) {
    this.checkAccess();
    this.responseStatus = undefined;
    await this.finish(taskId, "unconfirmed");
    let first = messages.length;
    while (first > 0 && (messages[first - 1].role === "system" || messages[first - 1].role === "toolResult")) first--;
    const candidates: Array<Candidate & { index: number; message: ToolMessage }> = [];
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message.role !== "toolResult") continue;
      const token = object(message.details)?.queryMindRead;
      const slot = typeof token === "string" ? this.slots.get(token) : undefined;
      if (!slot || slot.callId !== message.toolCallId || slot.name !== message.toolName ||
        message.content.length !== 1 || message.content[0]?.type !== "text" ||
        message.content[0].text !== slot.placeholder) continue;
      candidates.push({ slot, latest: index >= first, index, message });
    }
    if (!this.requests.size) {
      // Pi removed these messages from its active context. Their sources remain
      // available by reference, while the previously sent bodies can be freed.
      const active = new Set(candidates.map(({ slot }) => slot));
      for (const slot of this.delivered.keys()) if (!active.has(slot)) this.delivered.delete(slot);
    }
    if (!candidates.length) return undefined;
    const request: Request = { candidates, deliveries: [] };
    this.requests.set(taskId, request);
    const assistant = messages[first - 1];
    const model = candidates.find(({ slot, latest }) => latest && slot.model)?.slot.model ??
      (assistant?.role === "assistant" ? resolveModel(assistant.provider, assistant.model) : undefined);
    if (model && hasCompatiblePayload(model.api)) return undefined;
    const read = this.materialReader();
    for (const candidate of candidates) {
      if (candidate.latest) candidate.material = await read(candidate.slot.sourceId);
    }
    const result = [...messages];
    const slots = candidates.map((candidate): BodySlot => ({
      candidate,
      replace: (body) => { result[candidate.index] = { ...candidate.message, content: [{ type: "text", text: body }] }; },
    }));
    const serialized = messages.map(messageForEstimate);
    const base = JSON.stringify(serialized);
    const estimated = Math.max(estimateContextTokens(messages).tokens, estimatedTokens(base));
    const budget = model ? makeBudget(model, model.maxTokens, estimated, Buffer.byteLength(base), "Pi 消息与工具定义，结合历史用量和 UTF-8 估算") : undefined;
    await this.prepareDeliveries(request, await this.assemble(slots, model, budget));
    return result;
  }

  async beforeProviderRequest(taskId: TaskId, model: Model<Api>, payload: unknown) {
    if (payload && typeof payload === "object") payloadOwners.set(payload, this);
    this.checkAccess();
    const request = this.requests.get(taskId);
    const maxBytes = model.inputLimits?.maxRequestBytes;
    if (!request || !hasCompatiblePayload(model.api)) {
      this.checkSize(maxBytes, payload);
      return undefined;
    }
    await this.record(request.deliveries.splice(0), "unconfirmed");
    const body = object(payload);
    if (!body) {
      this.checkSize(maxBytes, payload);
      return undefined;
    }
    const responses = model.api !== "openai-completions";
    const entries = responses ? body.input : body.messages;
    if (!Array.isArray(entries)) {
      this.checkSize(maxBytes, payload);
      return undefined;
    }
    const targets = new Map(request.candidates.map((candidate) => [candidate.slot.placeholder, candidate]));
    const slots: BodySlot[] = [];
    const prepared = entries.map((entry) => {
      const row = object(entry);
      if (!row) return entry;
      const tool = responses ? row.type === "function_call_output" || row.type === "custom_tool_call_output" : row.role === "tool";
      const field = responses ? "output" : "content";
      const content = row[field];
      const candidate = tool && typeof content === "string" ? targets.get(content) : undefined;
      if (!candidate) return entry;
      targets.delete(candidate.slot.placeholder);
      const replacement = { ...row };
      slots.push({ candidate, replace: (text) => { replacement[field] = text; } });
      return replacement;
    });
    if (!slots.length) {
      this.checkSize(maxBytes, payload);
      return undefined;
    }
    const serialized = JSON.stringify(payload);
    const configuredOutput = responses ? body.max_output_tokens : body.max_completion_tokens ?? body.max_tokens;
    const reserve = positiveInt(configuredOutput) ?? model.maxTokens;
    const budget = makeBudget(model, reserve, estimatedTokens(serialized), Buffer.byteLength(serialized), "Pi 转换后的请求 JSON，含提示、消息、工具和协议字段，按 UTF-8 估算");
    const deliveries = await this.assemble(slots, model, budget, true);
    const outgoing = { ...body, [responses ? "input" : "messages"]: prepared };
    if (this.checkSize(maxBytes, outgoing)) await this.prepareDeliveries(request, deliveries);
    return outgoing;
  }

  async finish(taskId: TaskId, status: ReadAttempt["status"]) {
    const request = this.requests.get(taskId);
    if (!request) return;
    this.requests.delete(taskId);
    await this.record(request.deliveries, status);
    if (status === "responded") {
      for (const delivery of request.deliveries) this.delivered.set(delivery.slot, delivery);
    }
  }

  async close() {
    await Promise.all([...this.requests.keys()].map((taskId) => this.finish(taskId, "unconfirmed")));
  }

  private async record(deliveries: Delivery[], status: ReadAttempt["status"]) {
    if (!this.archive) return;
    for (const { attempt } of deliveries) await this.archive.recordReadAttempt({ ...attempt, status });
  }

  private async prepareDeliveries(request: Request, deliveries: Delivery[]) {
    await this.record(deliveries, "prepared");
    request.deliveries.push(...deliveries);
  }

  private checkSize(maxBytes: number | undefined, payload: unknown) {
    if (!exceedsRequestBytes(maxBytes, payload)) return true;
    this.oversizedRequest = true;
    return false;
  }

  private async select(callId: string, source: ReadSource, options?: ReadOptions, defaultRange?: Range): Promise<Selection> {
    if (options && (options.rowStart !== undefined || options.rowEnd !== undefined || options.columns !== undefined)) {
      const projection = Array.isArray(object(source.data)?.schema) ? projectSchema(source, options) : projectRows(source, options);
      source = await this.save(callId, projection);
      defaultRange = undefined;
    }
    const fallback = options?.mode === "full" ? undefined : defaultRange;
    const length = source.text.length;
    const start = options?.start ?? fallback?.start ?? 0;
    const requestedEnd = options?.end ?? fallback?.end ?? length;
    // Only a new explicit end is an upper bound. Archived selections remain exact.
    const end = options?.end === undefined ? requestedEnd : Math.min(requestedEnd, length);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || start > length ||
      end < start || end > length || !characterBoundary(source.text, start) || !characterBoundary(source.text, end)) {
      throw new AgentReadError(`read.start 须在 0 至 ${length} 内，read.end 须为不小于起点的安全整数。有效起止位置须在 UTF-16 字符边界上。`);
    }
    const range = { start, end };
    if (options?.mode === "search") {
      if (!options.query) throw new AgentReadError("read.query 需要提供可搜索的原文关键词。");
      const parentRef = source.id;
      const lineRanges = matchingLines(source.text, options.query, range);
      const text = lineSelection(source.text, lineRanges);
      source = await this.save(callId, { kind: "memory_selection", text, completeness: source.completeness, data: { parentRef, lineRanges } });
      return { source, range: { start: 0, end: text.length }, info: false };
    }
    return { source, range, info: options?.mode === "info" };
  }

  private async assemble(slots: BodySlot[], model: Model<Api> | undefined, budget: Budget | undefined, refresh = false): Promise<Delivery[]> {
    const metricsCache = new Map<string, StringMetrics>();
    const measure = (value: string): StringMetrics => {
      const cached = metricsCache.get(value);
      if (cached) return cached;
      const encoded = JSON.stringify(value);
      const metrics = { bytes: Buffer.byteLength(encoded), tokens: estimatedTokens(encoded) };
      metricsCache.set(value, metrics);
      return metrics;
    };
    const adjust = (original: string, replacement: string) => {
      if (!budget) return;
      const previous = measure(original);
      const encoded = measure(replacement);
      budget.tokens += encoded.tokens - previous.tokens;
      budget.bytes += encoded.bytes - previous.bytes;
    };
    const chosen: { slot: BodySlot; selection: Selection }[] = [];
    const retained: { slot: BodySlot; delivery: Delivery; fallback: string }[] = [];
    const read = this.materialReader();
    const historical = slots.flatMap(({ candidate }) => candidate.latest ? [] : candidate.slot.dependencies ?? []);
    const visible = historical.length ? this.archive?.visibleStoredSources?.([...new Set(historical)]) : undefined;
    for (const slot of slots) {
      const { latest, slot: binding } = slot.candidate;
      const verified = !latest && binding.dependencies?.every((id) => visible?.has(id));
      const currentVisible = latest && refresh ? this.archive?.visibleStoredSources?.([binding.sourceId]) : undefined;
      const material = verified ? undefined
        : latest && !refresh ? slot.candidate.material
        : currentVisible && !currentVisible.has(binding.sourceId) ? undefined
        : await read(binding.sourceId);
      if (!verified && !material) {
        const unavailable = JSON.stringify({ ok: false, code: "read_unavailable", message: "引用不存在或当前无法读取。" });
        adjust(binding.placeholder, unavailable);
        slot.replace(unavailable);
        continue;
      }
      if (latest) {
        binding.dependencies = material!.dependencies;
        const selection = await this.select(binding.callId, material!.source, binding.options, binding.defaultRange);
        chosen.push({ slot, selection });
        continue;
      }
      const delivery = this.delivered.get(binding);
      if (!delivery) continue;
      const { start } = delivery.attempt;
      const end = binding.defaultRange?.end ?? delivery.attempt.end;
      const sameModel = delivery.provider === model?.provider && delivery.attempt.model === model?.id;
      const fallback = JSON.stringify({ ref: binding.sourceId, selected: binding.defaultRange, delivered: { start, end: start }, next: start,
        gap: { reason: sameModel ? "context_or_request_limit" : "model_changed", start, end } });
      adjust(binding.placeholder, fallback);
      slot.replace(fallback);
      if (sameModel) retained.push({ slot, delivery, fallback });
    }

    // Account for every receipt's envelope before assigning any room to bodies.
    const selected = chosen.map(({ slot, selection }) => {
      const binding = slot.candidate.slot;
      const { source, range, info } = selection;
      const sourceMetadata = sourceInfo(source);
      const selectionTokens = estimatedTokens(source.text, range.start, range.end);
      const build = (end: number, occupied: number, compact: boolean) => {
        const metrics = budget && {
          model: model?.id, window: budget.contextWindow, gatewayInputLimit: budget.gatewayInputLimit,
          responseReserve: budget.responseReserve, otherInputEstimate: occupied,
          availableEstimate: Math.max(0, budget.inputLimit - occupied), maxRequestBytes: budget.maxRequestBytes,
          basis: `本次分配前估算，可用量包含可让出的先前正文空间。${budget.basis}`,
        };
        const location = {
          delivered: { start: range.start, end }, next: end < range.end ? end : range.end < source.text.length ? range.end : undefined,
          gap: info ? "info" : end < range.end ? {
            reason: compact ? "request_byte_limit" : budget ? "context_or_request_limit" : "window_unknown",
            start: end, end: range.end,
          } : undefined,
        };
        const body = JSON.stringify(compact ? {
          ref: source.id, code: sourceMetadata.code, ...location,
          window: { availableEstimate: metrics?.availableEstimate, maxRequestBytes: metrics?.maxRequestBytes },
        } : {
          ...sourceMetadata, caption: binding.caption, selected: range, selectionTokens, ...location, window: metrics,
        });
        return end > range.start ? body + "\n\n" + source.text.slice(range.start, end) : body;
      };
      const minimum = build(range.start, budget?.tokens ?? 0, false);
      adjust(binding.placeholder, minimum);
      return { slot, selection, binding, build, minimum };
    });

    const compact = budget?.maxRequestBytes !== undefined && budget.bytes > budget.maxRequestBytes;
    if (compact) {
      for (const part of selected) {
        const minimum = part.build(part.selection.range.start, budget.tokens, true);
        adjust(part.minimum, minimum);
        part.minimum = minimum;
      }
    }

    const deliveries: Delivery[] = [];
    for (const { slot, selection, binding, build, minimum } of selected) {
      const { source, range, info } = selection;
      const baseline = measure(minimum);
      const occupied = Math.max(0, (budget?.tokens ?? 0) - baseline.tokens);
      const fits = (body: string) => {
        if (!budget) return false;
        const encoded = measure(body);
        return budget.tokens - baseline.tokens + encoded.tokens <= budget.inputLimit
          && (budget.maxRequestBytes === undefined || budget.bytes - baseline.bytes + encoded.bytes <= budget.maxRequestBytes);
      };
      // JSON escaping cannot reduce a prefix below one byte per UTF-16 unit,
      // and this estimator charges at least one token per three units. Any
      // larger candidate cannot fit, even without counting its envelope.
      const maxUnits = budget ? Math.min(
        Math.floor(budget.inputLimit - budget.tokens + baseline.tokens) * 3,
        (budget.maxRequestBytes ?? Infinity) - budget.bytes + baseline.bytes,
      ) : 0;
      const full = !info && budget && range.end - range.start <= maxUnits ? build(range.end, occupied, compact) : undefined;
      const end = full !== undefined && fits(full) ? range.end
        : info || !budget ? range.start
        : fitPrefix(source.text, range, (point) => point - range.start <= maxUnits && fits(build(point, occupied, compact)));
      const proposed = end === range.end && full !== undefined ? full : build(end, occupied, compact);
      const body = end === range.start && budget && !fits(proposed) ? minimum : proposed;
      slot.replace(body);
      adjust(minimum, body);
      if (end <= range.start) continue;
      deliveries.push({
        slot: binding, body, provider: model!.provider,
        attempt: { id: randomUUID(), sourceId: source.id, toolCallId: binding.callId, model: model!.id,
          start: range.start, end, status: "prepared" },
      });
    }
    // Only reuse confirmed bodies after new reads have been allocated space.
    // The exact previous text keeps matching request prefixes cacheable.
    if (budget) for (const { slot, delivery, fallback } of retained.reverse()) {
      adjust(fallback, delivery.body);
      if (budget.tokens <= budget.inputLimit && (budget.maxRequestBytes === undefined || budget.bytes <= budget.maxRequestBytes)) {
        slot.replace(delivery.body);
      } else {
        adjust(delivery.body, fallback);
      }
    }
    return deliveries;
  }
}

function hasCompatiblePayload(api: Api) {
  return api === "openai-completions" || api === "openai-responses" || api === "azure-openai-responses";
}

function messageForEstimate(message: Message) {
  if (message.role === "toolResult") return {
    role: message.role, name: message.toolName, tool_call_id: message.toolCallId, content: message.content,
  };
  if (message.role === "assistant") return { role: message.role, content: message.content };
  return message;
}

function makeBudget(model: Model<Api>, responseReserve: number, tokens: number, bytes: number, basis: string): Budget {
  const gatewayInputLimit = model.provider === "magpie" ? positiveInt(Number(process.env.MAGPIE_INPUT_LIMIT)) : undefined;
  const inputLimit = Math.max(0, Math.min(model.contextWindow - responseReserve, gatewayInputLimit ?? Infinity));
  return {
    contextWindow: model.contextWindow, responseReserve, gatewayInputLimit, inputLimit,
    maxRequestBytes: model.inputLimits?.maxRequestBytes, tokens, bytes, basis,
  };
}

function positiveInt(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function sourceInfo({ id, kind, text, completeness, data, previousDelivery }: ReadSource) {
  const metadata = object(data)?.metadata;
  const code = object(metadata)?.code;
  let lines = text ? 1 : 0;
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) lines++;
  return {
    ref: id, version: id, kind, completeness, length: text.length,
    bytes: Buffer.byteLength(text), lines,
    estimatedTokens: estimatedTokens(text), origin: object(data)?.parentRef, metadata, previousDelivery,
    ...(typeof code === "string" ? { ok: false, code } : {}),
  };
}

export function estimatedTokens(text: string, start = 0, end = text.length) {
  // Rates approximate tokenization. CJK code points are near one token, while
  // other non-ASCII code points and emoji use a conservative two-token rate.
  let ascii = 0;
  let nonAscii = 0;
  for (let index = start; index < end;) {
    const codePoint = text.codePointAt(index)!;
    const width = codePoint > 0xffff ? 2 : 1;
    if (codePoint <= 0x7f) ascii += 1;
    else if (isCjkCodePoint(codePoint)) nonAscii += 1;
    else nonAscii += 2;
    index += width;
  }
  return Math.ceil(ascii / 3 + nonAscii);
}

function isCjkCodePoint(codePoint: number) {
  return (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x20000 && codePoint <= 0x323af);
}

function characterBoundary(text: string, index: number) {
  return index === 0 || index === text.length || !(/[\udc00-\udfff]/.test(text[index] ?? "") && /[\ud800-\udbff]/.test(text[index - 1] ?? ""));
}

function fitPrefix(text: string, range: Range, fits: (end: number) => boolean) {
  let low = range.start;
  let high = range.end;
  while (low < high) {
    const candidate = low + Math.ceil((high - low) / 2);
    if (fits(candidate)) low = candidate;
    else high = candidate - 1;
  }
  return characterBoundary(text, low) ? low : low - 1;
}

function lineSelection(text: string, ranges: Range[]) {
  return ranges.map(({ start, end }) => JSON.stringify({ start, end, text: text.slice(start, end) })).join("\n");
}

function matchingLines(text: string, query: string, range: Range) {
  const hits: Range[] = [];
  let cursor = range.start;
  for (let index = text.indexOf(query, cursor); index >= 0 && index + query.length <= range.end; index = text.indexOf(query, cursor)) {
    const start = Math.max(range.start, index ? text.lastIndexOf("\n", index - 1) + 1 : 0);
    const newline = text.indexOf("\n", index + query.length);
    const end = Math.min(range.end, newline < 0 ? text.length : newline);
    hits.push({ start, end });
    cursor = Math.max(end + 1, index + query.length);
  }
  return hits;
}

function projectRows(source: ReadSource, options: ReadOptions): ReadDocument {
  const data = object(source.data);
  const result = object(data?.result) as ResultData | undefined;
  if (!result || !Array.isArray(result.columns) || !Array.isArray(result.rows)) {
    throw new AgentReadError("read.rowStart、read.rowEnd 和 read.columns 只适用于已校验的结果。");
  }
  const rowStart = options.rowStart ?? 1;
  const rowCount = result.rows.length;
  const rowEnd = Math.min(options.rowEnd ?? rowCount, rowCount);
  if (!rowCount && (options.rowStart !== undefined || options.rowEnd !== undefined)) {
    throw new AgentReadError("本次结果为 0 行，没有可按行号读取的数据。");
  }
  if (rowCount && (rowStart > rowCount || rowEnd < rowStart)) {
    throw new AgentReadError(`read.rowStart 的可用范围是 1 至 ${rowCount}，read.rowEnd 不能小于起始行。`);
  }
  const columns = options.columns ?? result.columns;
  const offsets = options.columns ? columns.map((column) => {
    const index = result.columns.indexOf(column);
    if (index < 0 || index !== result.columns.lastIndexOf(column)) throw new AgentReadError("read.columns 需要使用可唯一定位的真实结果列名。");
    return index;
  }) : undefined;
  const rows = result.rows.slice(rowStart - 1, rowEnd).map((row) => offsets ? offsets.map((index) => row[index]) : row);
  return {
    kind: "memory_selection", completeness: source.completeness,
    text: JSON.stringify({ columns, rowStart, rowEnd, rows }),
    data: { parentRef: source.id, metadata: { ...object(data?.metadata), rowCount, rowStart, rowEnd, columns: columns.length,
      ...(options.rowEnd !== undefined ? { requestedRowEnd: options.rowEnd } : {}), endOfResult: rowEnd === rowCount } } as ReadSource["data"],
  };
}

export function schemaText(schema: SchemaDocument[]) {
  return schema.map(({ heading, columns, keys }) => [heading, ...columns.map(({ text }) => text), ...keys].join("\n")).join("\n\n");
}

function projectSchema(source: ReadSource, options: ReadOptions): ReadDocument {
  if (options.rowStart !== undefined || options.rowEnd !== undefined || !options.columns) {
    throw new AgentReadError("Schema 可用 read.columns 选择列，行号筛选适用于查询结果。");
  }
  const schema = object(source.data)?.schema as SchemaDocument[];
  const columns = new Set(options.columns);
  const catalog = new Set(schema.flatMap((table) => table.columns.map(({ name }) => name)));
  if (options.columns.some((name) => !catalog.has(name))) throw new AgentReadError("read.columns 需要使用本次 Schema 返回的真实列名。");
  return {
    kind: "memory_selection", completeness: source.completeness,
    text: schemaText(schema.map((table) => ({ ...table, columns: table.columns.filter(({ name }) => columns.has(name)), keys: [] }))),
    data: { parentRef: source.id, metadata: { selectedColumns: columns.size } },
  };
}
