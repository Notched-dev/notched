import assert from "node:assert/strict";
import { test } from "node:test";
import { parseAnswerJson } from "../src/answerJson.js";

test("a model's JSON answer is read plain, fenced or with a line of prose; anything else is undefined", () => {
  assert.deepEqual(parseAnswerJson('{"requirements":[]}'), { requirements: [] });
  assert.deepEqual(parseAnswerJson('```json\n{"requirements":[]}\n```'), { requirements: [] });
  assert.deepEqual(parseAnswerJson('Here is the plan:\n{"requirements":[{"id":"a"}]}'), { requirements: [{ id: "a" }] });
  assert.equal(parseAnswerJson("I cannot help with that."), undefined);
  assert.equal(parseAnswerJson('{"requirements": ['), undefined);
});
