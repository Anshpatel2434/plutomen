/** Request ids in the engine log (src/trace.ts). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTraceId, traceTag, withTraceId } from "../src/trace";

test("a trace id follows its request through awaits, and only its own", async () => {
  assert.equal(traceTag(), "");
  const seen: string[] = [];
  const job = (id: string, ms: number) =>
    withTraceId(id, async () => {
      await new Promise((r) => setTimeout(r, ms));
      seen.push(traceTag());
    });
  await Promise.all([job("Q1", 20), job("Q2", 5)]);
  assert.deepEqual(seen.sort(), ["[Q1] ", "[Q2] "]);
  assert.equal(traceTag(), "");
});

test("a header value is cleaned before it reaches a log line", () => {
  assert.equal(cleanTraceId("XD12"), "XD12");
  assert.equal(cleanTraceId("XD12~p1"), "XD12~p1"); // paraphrase ids keep their cluster mark
  assert.equal(cleanTraceId("a b\n[c]"), "abc");
  assert.equal(cleanTraceId(""), null);
  assert.equal(cleanTraceId(undefined), null);
  assert.equal(cleanTraceId("x".repeat(100))?.length, 64);
});
