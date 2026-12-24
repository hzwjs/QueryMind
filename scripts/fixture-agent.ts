import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createProvider } from "@earendil-works/pi-ai/models";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

export const fixtureAgent = {
  async respond({ messages }: TranscriptContext, _signal?: AbortSignal) {
    let index = messages.length - 1;
    while (messages[index]?.role === "system") index--;
    const last = messages[index];
    if (last?.role === "user") {
      const query = typeof last.content === "string" ? last.content : "facts";
      return call("schema_search", { query, limit: 8 });
    }
    if (last?.role !== "toolResult") return fauxAssistantMessage("结束。");
    const details = last.details as { tables?: { name: string }[]; executionId?: string; resultId?: string; ok?: boolean } | undefined;
    switch (last.toolName) {
      case "schema_search":
        if (!details?.tables?.length) return fauxAssistantMessage("没有找到候选表。");
        return call("schema_describe", { tables: details.tables.map((table) => table.name) });
      case "schema_describe":
        if (!details?.tables?.length) return fauxAssistantMessage("没有取得表结构。");
        return call("execute_sql", { sql: "SELECT COUNT(*) AS row_count FROM facts" });
      case "execute_sql":
        if (!details?.executionId) return fauxAssistantMessage("执行失败。");
        return call("validate_result", { executionId: details.executionId });
      case "validate_result":
        if (!details?.resultId) return fauxAssistantMessage("校验失败。");
        return call("render_openui", {
          resultId: details.resultId, layout: [{ items: [{ kind: "metric", label: "记录数", field: "row_count" }] }],
        });
      case "render_openui":
        return fauxAssistantMessage(details?.ok ? "查询完成。" : "结果已校验，视图生成失败。");
      default: return fauxAssistantMessage("结束。");
    }
  },
};

function call(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

export function fixtureProvider() {
  const core = createFauxCore({ provider: "querymind-mock", models: [{ id: "querymind-mock", name: "QueryMind Fixture" }] });
  return createProvider({
    id: core.provider,
    models: core.models,
    auth: { apiKey: { name: "Fixture", resolve: async () => ({ auth: {} }) } },
    api: {
      stream: (model, context, options) => {
        core.appendResponses([(transcript, request) => fixtureAgent.respond(transcript, request?.signal)]);
        return core.stream(model, context, options);
      },
      streamSimple: (model, context, options) => {
        core.appendResponses([(transcript, request) => fixtureAgent.respond(transcript, request?.signal)]);
        return core.streamSimple(model, context, options);
      },
    },
  });
}
