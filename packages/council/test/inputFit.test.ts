import assert from "node:assert/strict";
import { test } from "node:test";
import { fitCouncilInput } from "../src/inputFit.js";

test("input fitting drops older conversation turns before shortening a marked pasted report", () => {
  const report = `BEGIN-REPORT ${"report detail ".repeat(120)} END-REPORT`;
  const prompt = `Please assess this report.\n\n<pasted_content source="agent">${report}</pasted_content>\n\nQuestion: should I implement recommendation two?`;
  const context = `User: ${"old question ".repeat(50)}\nAssistant: ${"old answer ".repeat(50)}\nUser: Keep recommendation two in view.`;
  const result = fitCouncilInput({ prompt, context }, 1_000, true);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.conversationMessagesDropped, 2);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.match(result.input.prompt, /BEGIN-REPORT/);
  assert.match(result.input.prompt, /END-REPORT/);
  assert.match(result.input.prompt, /Question: should I implement recommendation two\?/);
  assert.match(result.input.prompt, /\[\.\.\. \d+ characters left out by Notched \.\.\.\]/);
  assert.equal(result.input.context, "User: Keep recommendation two in view.");
  assert.equal(result.fitting.charactersOmitted, result.fitting.originalPromptCharacters + result.fitting.originalContextCharacters - result.fitting.fittedPromptCharacters - result.fitting.fittedContextCharacters);
  assert.equal(JSON.stringify(result.fitting).includes("report detail"), false);
});

test("input fitting recognizes an unmarked long report paragraph but keeps the user's framing and last request", () => {
  const prompt = `I received this report.\n\nFinding one: ${"synthetic report contents ".repeat(80)}\n\nPlease implement the second recommendation only.`;
  const result = fitCouncilInput({ prompt }, 1_000, true);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.match(result.input.prompt, /^I received this report\./);
  assert.match(result.input.prompt, /Please implement the second recommendation only\.$/);
  assert.match(result.input.prompt, /\[\.\.\. \d+ characters left out by Notched \.\.\.\]/);
});

test("input fitting recognizes an unmarked one-paragraph report with a clear question at the end", () => {
  const prompt = `Here is the agent report: ${"synthetic report contents ".repeat(100)} What should I do next?`;
  const result = fitCouncilInput({ prompt }, 1_000, true);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.match(result.input.prompt, /^Here is the agent report:/);
  assert.match(result.input.prompt, /What should I do next\?$/);
  assert.match(result.input.prompt, /\[\.\.\. \d+ characters left out by Notched \.\.\.\]/);
});

test("input fitting refuses to drop the user's own words when no pasted block can be shortened", () => {
  const prompt = `Please preserve every word in this long instruction: ${"change this code and verify the result; ".repeat(100)}`;
  const result = fitCouncilInput({ prompt }, 1_000, true);
  assert.equal(result.fitting.fits, false);
  assert.equal(result.fitting.promptBlocksShortened, 0);
  assert.equal(result.input.prompt, prompt);
});

test("above 16,000 tokens a higher budget sends no more text: it is room for the answers", () => {
  const context = Array.from({ length: 60 }, (_, index) => `user: message ${index} ${"word ".repeat(60)}`).join("\n");
  const sent = (budget: number) => {
    const { input } = fitCouncilInput({ prompt: "Fix the login form.", context }, budget, true);
    return input.prompt.length + (input.context?.length ?? 0);
  };
  assert.equal(sent(20_000), sent(16_000));
  assert.equal(sent(24_000), sent(16_000));
  assert.ok(sent(8_000) < sent(16_000), "a lower budget still sends less");
});

test("a long request the user typed is not refused while the whole budget has room for it", () => {
  const prompt = `Please change this: ${"and also this part of it ".repeat(260)}`;
  assert.equal(fitCouncilInput({ prompt }, 16_000, true).fitting.fits, false);
  const roomy = fitCouncilInput({ prompt }, 24_000, true);
  assert.equal(roomy.fitting.fits, true);
  assert.equal(roomy.input.prompt, prompt);
});
