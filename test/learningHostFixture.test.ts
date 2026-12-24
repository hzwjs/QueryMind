import assert from "node:assert/strict";
import test from "node:test";
import type { SystemMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";

test("fixture follows the last user or tool after Pi records a tool-set change", async () => {
  const user: UserMessage = { role: "user", timestamp: 1, content: "统计记录" };
  const revision: SystemMessage = { role: "system", timestamp: 3, content: "", toolsAdded: [] };
  const first = await fixtureAgent.respond(normalizeContext({ messages: [user, revision] }));
  assert.equal(first.content[0]?.type, "toolCall");
  assert.equal(first.content[0].name, "schema_search");
  assert.equal(first.content[0].arguments.query, "统计记录");
  const receipt: ToolResultMessage = {
    role: "toolResult", timestamp: 2, toolCallId: first.content[0].id, toolName: "schema_search",
    content: [{ type: "text", text: "已找到候选表。" }], details: { tables: [{ name: "facts" }] }, isError: false,
  };
  const second = await fixtureAgent.respond(normalizeContext({ messages: [user, first, receipt, revision] }));
  assert.equal(second.content[0]?.type, "toolCall");
  assert.equal(second.content[0].name, "schema_describe");
  assert.deepEqual(second.content[0].arguments.tables, ["facts"]);
});
