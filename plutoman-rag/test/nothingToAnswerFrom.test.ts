import { test, after } from "node:test";
import assert from "node:assert/strict";
import { nothingToAnswerFrom } from "../src/retrieval/generate";
import { closePool } from "../src/db";
import { cacheClient } from "../src/cache";

after(async () => {
  cacheClient.disconnect();
  await closePool();
});

const hit = { chunkId: "c1" } as never;

test("no hits and no computed block: nothing to answer from", () => {
  assert.equal(nothingToAnswerFrom([], null), true);
  assert.equal(nothingToAnswerFrom([], { block: "   " } as never), true);
});

test("a computed block alone is enough to answer (premise correction, not-recorded note)", () => {
  assert.equal(
    nothingToAnswerFrom([], { block: "CHECK THE QUESTION'S ASSUMPTIONS:\n- ABB supplies no cables" } as never),
    false
  );
});

test("hits alone are enough to answer", () => {
  assert.equal(nothingToAnswerFrom([hit], null), false);
});
