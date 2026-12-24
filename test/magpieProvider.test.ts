import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { magpieProvider } from "../server/magpieProvider.ts";

test("Magpie only declares a request byte limit when the gateway supplies one", (t) => {
  const original = process.env.MAGPIE_MAX_REQUEST_BYTES;
  t.after(() => {
    if (original === undefined) delete process.env.MAGPIE_MAX_REQUEST_BYTES;
    else process.env.MAGPIE_MAX_REQUEST_BYTES = original;
  });
  delete process.env.MAGPIE_MAX_REQUEST_BYTES;
  assert.equal(magpieProvider().getModels()[0].inputLimits?.maxRequestBytes, undefined);
  process.env.MAGPIE_MAX_REQUEST_BYTES = "1000000";
  assert.equal(magpieProvider().getModels()[0].inputLimits?.maxRequestBytes, 1_000_000);
  process.env.MAGPIE_MAX_REQUEST_BYTES = "0";
  assert.throws(() => magpieProvider(), /正整数/);
});

test("Magpie sends an output token limit within the gateway cap", async (t) => {
  const previousBaseUrl = process.env.MAGPIE_BASE_URL;
  process.env.MAGPIE_BASE_URL = "https://magpie.invalid/v1";
  t.after(() => {
    if (previousBaseUrl === undefined) delete process.env.MAGPIE_BASE_URL;
    else process.env.MAGPIE_BASE_URL = previousBaseUrl;
  });
  const provider = magpieProvider();
  const [model] = provider.getModels();
  const models = createModels();
  models.setProvider(provider);
  const requests: unknown[] = [];
  const fetchResponse: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
    requests.push(await request.json());
    return Response.json({ error: { message: "Fixture request stopped." } }, { status: 400 });
  };
  for (const reasoning of [undefined, "low"] as const) {
    await models.completeSimple(model, { messages: [{ role: "user", content: "Count the records.", timestamp: Date.now() }] }, {
      apiKey: randomUUID(), fetch: fetchResponse, reasoning,
    });
  }
  assert.equal(requests.length, 2);
  for (const request of requests) assert.partialDeepStrictEqual(request, { max_completion_tokens: 128_000 });
});

function streamingRequest(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const provider = magpieProvider();
  const [model] = provider.getModels();
  const models = createModels();
  models.setProvider(provider);
  const parent = new AbortController();
  const encoder = new TextEncoder();
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let aborted = false;
  const stream = models.streamSimple(model, { messages: [{ role: "user", content: "Count.", timestamp: Date.now() }] }, {
    apiKey: randomUUID(), reasoning: "low", signal: parent.signal,
    fetch: async (_input, init) => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        body = controller;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          controller.error(new DOMException("Canceled", "AbortError"));
        }, { once: true });
      },
    }), { headers: { "Content-Type": "text/event-stream" } }),
  });
  const events = stream[Symbol.asyncIterator]();
  return { stream, events, parent, aborted: () => aborted,
    ping() { body.enqueue(encoder.encode(": ping\n\n")); },
  };
}

test("low-effort streaming follows the provider and carries the caller's abort", async (t) => {
  const { stream, events, aborted, parent, ping } = streamingRequest(t);
  assert.equal((await events.next()).value.type, "start");
  ping();
  t.mock.timers.tick(90_000);
  assert.equal(aborted(), false);
  parent.abort();
  assert.equal((await stream.result()).stopReason, "aborted");
  assert.equal(aborted(), true);
});
