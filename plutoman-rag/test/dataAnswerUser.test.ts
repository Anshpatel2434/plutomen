/**
 * The answer step must see the premise / not-recorded notes even when the
 * database returned no table, so it can say what the records do not contain.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { dataAnswerUser } from "../src/data/dataEngine";
import { closePool } from "../src/db";
import { cacheClient } from "../src/cache";

// Importing the engine opens the pool and the Redis client; release both so the process exits.
after(async () => {
  cacheClient.disconnect();
  await closePool();
});

test("a not-recorded note reaches the answer step when there is no table", () => {
  const user = dataAnswerUser(
    "What was the vendor's inspector's badge number?",
    [],
    ["The inspection records hold nothing about badge number. Say that the reports do not record it."],
    []
  );
  assert.match(user, /CHECK THE QUESTION'S ASSUMPTIONS:/);
  assert.match(user, /hold nothing about badge number/);
  assert.match(user, /\(no table: the records do not hold the figure asked about\)/);
});

test("a premise note comes before the result and the question", () => {
  const user = dataAnswerUser(
    "of our 20 reports, how many failed?",
    [{ title: "Failed reports", columns: ["count"], rows: [{ count: 11 }] } as never],
    ["The question assumes 20 reports; the records hold 11. Say so before answering."],
    []
  );
  const notesAt = user.indexOf("CHECK THE QUESTION'S ASSUMPTIONS:");
  const resultAt = user.indexOf("RESULT");
  const questionAt = user.indexOf("QUESTION: of our 20 reports");
  assert.ok(notesAt >= 0 && notesAt < resultAt && resultAt < questionAt, "order: notes, RESULT, QUESTION");
});

test("no notes and no tables leaves no assumptions block", () => {
  const user = dataAnswerUser("hello", [], [], []);
  assert.doesNotMatch(user, /CHECK THE QUESTION/);
});
