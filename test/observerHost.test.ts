import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Message, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { fixtureAgent } from "../scripts/fixture-agent.ts";
import { createApp } from "../server/app.ts";
import type { MvpEvent } from "../server/types.ts";

function useTool(name: string, args: Parameters<typeof fauxToolCall>[1]) {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function lastTool(messages: readonly Message[]) {
  const item = messages.at(-1);
  return item?.role === "toolResult" ? item : undefined;
}

function toolText(messages: readonly Message[]) {
  return lastTool(messages)?.content.flatMap((item) => item.type === "text" ? [item.text] : []).join("") ?? "";
}

function events(text: string) {
  return [...text.matchAll(/^id: \d+\ndata: (.+)$/gm)].map(([, data]) => JSON.parse(data) as MvpEvent);
}

async function waitFor<T>(get: () => Promise<T>, check: (value: T) => boolean, message = "observer did not finish") {
  const deadline = Date.now() + 6_000;
  for (;;) {
    const value = await get();
    if (check(value)) return value;
    if (Date.now() >= deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function setup(t: TestContext) {
  const state = await mkdtemp(join(tmpdir(), "querymind-observer-"));
  const app = createApp(Date.now, join(state, "missing-client"), state, { observer: true });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api/mvp/`;
  let cookie = "";
  const request = (path: string, body?: unknown) => fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie, connection: "close", "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const session = await request("sessions");
  assert.equal(session.status, 200);
  cookie = session.headers.get("set-cookie")!.split(";")[0];
  t.after(async () => {
    app.locals.observer?.close();
    app.locals.learning?.close();
    const closing = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closing;
    app.locals.conversations.close();
    await rm(state, { recursive: true, force: true });
  });
  return { request };
}

test("a published session is reviewed by a read-only observer that writes ordinary knowledge", async (t) => {
  const api = await setup(t);
  const question = "记录一项可复用的合成约定";
  let sourceRef = "";
  let observerCalls = 0;
  t.mock.method(fixtureAgent, "respond", async ({ messages }: TranscriptContext) => {
    const tools = getCurrentTools(messages);
    const observer = tools.some(({ name }) => name === "knowledge_write") &&
      !tools.some(({ name }) => name === "execute_sql");
    if (!observer) return fauxAssistantMessage("业务回答");
    observerCalls++;
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["knowledge_write", "memory_read"]);
    const last = lastTool(messages);
    if (!last) return useTool("memory_read", {});
    if (last.toolName === "memory_read" && !sourceRef) {
      sourceRef = toolText(messages).match(/"ref":"([^\"]+\/user)"/)?.[1] ?? "";
      assert.ok(sourceRef);
      return useTool("memory_read", { ref: sourceRef });
    }
    if (last.toolName === "memory_read") {
      assert.match(toolText(messages), new RegExp(question));
      return useTool("knowledge_write", {
        action: "create", title: "合成约定", body: "可复用正文", sources: [sourceRef],
      });
    }
    if (last.toolName === "knowledge_write") {
      assert.match(toolText(messages), /"ok":true/);
      return fauxAssistantMessage("观察完成");
    }
    throw new Error("unexpected observer tool");
  });

  const ref = crypto.randomUUID();
  const submitted = await api.request("turns", { question, recoveryRef: ref });
  assert.equal(submitted.status, 202);
  const run = await submitted.json() as { runId: string; accessToken: string };
  const stream = await api.request(`runs/${run.runId}/events?accessToken=${encodeURIComponent(run.accessToken)}`);
  assert.equal(stream.status, 200);
  assert.equal(events(await stream.text()).at(-1)?.type, "run.completed");

  const knowledge = await waitFor(async () => {
    const response = await api.request("knowledge?q=" + encodeURIComponent("合成约定"));
    assert.equal(response.status, 200);
    return await response.json() as { items: Array<{ title: string }> };
  }, (value) => value.items.some(({ title }) => title === "合成约定"), `observer did not finish after ${observerCalls} model calls`);
  assert.equal(knowledge.items.filter(({ title }) => title === "合成约定").length, 1);
  assert.ok(observerCalls >= 1);

  const sessions = await api.request("sessions");
  assert.equal(sessions.status, 200);
  const directory = await sessions.json() as { sessions: Array<{ title: string }> };
  assert.equal(directory.sessions.length, 1);
  assert.ok(directory.sessions.every(({ title }) => title !== "观察会话"));
});
