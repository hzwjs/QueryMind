import assert from "node:assert/strict";
import test from "node:test";
import { createPiInput, inputText, parsePiInput, samePiInput, serializePiInput } from "../server/userInput.ts";

const pixel = Buffer.from([0, 1, 2]).toString("base64");

test("builds Pi text and image blocks from an input request", () => {
  const value = createPiInput("看这张图", [{ data: pixel, mimeType: "image/png", name: "sample.png" }]);
  assert.deepEqual(value, {
    question: "看这张图",
    content: [
      { type: "text", text: "看这张图" },
      { type: "image", data: pixel, mimeType: "image/png" },
    ],
  });
  assert.equal(inputText(value?.content), "看这张图");
  assert.deepEqual(parsePiInput(serializePiInput(value?.content)), value?.content);
});

test("accepts an image-only request and rejects unsupported image input", () => {
  const value = createPiInput("", [{ data: pixel, mimeType: "image/jpeg" }]);
  assert.equal(value?.question, "图片");
  assert.equal(inputText(value?.content), "图片");
  assert.equal(createPiInput("看图", [{ data: pixel, mimeType: "application/pdf" }]), undefined);
  assert.equal(createPiInput("看图", [{ data: "bad", mimeType: "image/png" }]), undefined);
  assert.equal(createPiInput("看图", "图片"), undefined);
});

test("keeps text input idempotent for recovery checks", () => {
  assert.equal(samePiInput("问题", "问题"), true);
  assert.equal(samePiInput("问题", [{ type: "text", text: "问题" }]), false);
});
