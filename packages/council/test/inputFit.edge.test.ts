import assert from "node:assert/strict";
import { test } from "node:test";
import { fitCouncilInput } from "../src/inputFit.js";

const MARKER = /\[\.\.\. (\d+) characters left out by Notched \.\.\.\]/;
const hasLoneSurrogate = (value: string) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);

test("the source limit is 40% of the budget split across the calls, never below 64 characters", () => {
  assert.equal(fitCouncilInput({ prompt: "x" }, 1_000, true).fitting.estimatedSourceCharacterLimit, 320);
  assert.equal(fitCouncilInput({ prompt: "x" }, 1_000, false).fitting.estimatedSourceCharacterLimit, 400);
  assert.equal(fitCouncilInput({ prompt: "x" }, 0, false).fitting.estimatedSourceCharacterLimit, 64);
  assert.equal(fitCouncilInput({ prompt: "x" }, 1, true).fitting.estimatedSourceCharacterLimit, 64);
});

test("input that already fits comes back unchanged, and an empty context is left out", () => {
  const input = { prompt: "Fix the flaky test.", context: "User: earlier\nAssistant: reply" };
  const result = fitCouncilInput(input, 10_000, true);
  assert.deepEqual(result.input, input);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.charactersOmitted, 0);
  assert.equal(result.fitting.conversationMessagesDropped, 0);
  assert.equal("context" in fitCouncilInput({ prompt: "x", context: "" }, 10_000, true).input, false);
  assert.equal("context" in fitCouncilInput({ prompt: "" }, 0, false).input, false);
});

test("the newest conversation turn is never dropped, even when it alone is over the limit", () => {
  const context = `User: ${"old ".repeat(40)}\nAssistant: ${"older reply ".repeat(40)}\nuser: ${"newest ".repeat(200)}`;
  const result = fitCouncilInput({ prompt: "Q?", context }, 1_000, true);
  assert.equal(result.fitting.conversationMessagesDropped, 2);
  assert.match(result.input.context!, /^user: newest/);
  assert.equal(result.input.prompt, "Q?");
});

test("lines without a known speaker stay with the turn before them instead of starting a turn", () => {
  const context = `User: first\nNote: still the first turn\n${"detail ".repeat(60)}\nAssistant: second`;
  const result = fitCouncilInput({ prompt: "Q?", context }, 1_000, true);
  assert.equal(result.fitting.conversationMessagesDropped, 1);
  assert.equal(result.input.context, "Assistant: second");
});

test("a shortened block keeps its first and last characters and its marker states exactly what it left out", () => {
  const body = `HEAD-${"abcdefghij".repeat(200)}-TAIL`;
  const prompt = `Please look.\n\n<pasted_content>${body}</pasted_content>\n\nWhat now?`;
  const result = fitCouncilInput({ prompt }, 1_000, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  const kept = /<pasted_content>([\s\S]*)<\/pasted_content>/.exec(result.input.prompt)![1]!;
  const marker = MARKER.exec(kept)!;
  const before = kept.slice(0, marker.index);
  const after = kept.slice(marker.index + marker[0].length);
  assert.ok(body.startsWith(before) && before.startsWith("HEAD-"));
  assert.ok(body.endsWith(after) && after.endsWith("-TAIL"));
  assert.equal(before.length + Number(marker[1]) + after.length, body.length);
  assert.match(result.input.prompt, /^Please look\.\n\n<pasted_content>/);
  assert.match(result.input.prompt, /<\/pasted_content>\n\nWhat now\?$/);
});

test("with two pasted blocks the later one is shortened first, and the earlier one is left alone when that suffices", () => {
  const first = `FIRST ${"one ".repeat(60)}`;
  const second = `SECOND ${"two ".repeat(400)}`;
  const prompt = `Intro.\n\n<pasted_content>${first}</pasted_content>\n\n<pasted_content>${second}</pasted_content>\n\nQuestion?`;
  const result = fitCouncilInput({ prompt }, 2_000, true);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.ok(result.input.prompt.includes(`<pasted_content>${first}</pasted_content>`));
});

test("a fenced code block is shortened inside its fences, which stay intact", () => {
  const prompt = `Why does this fail?\n\n\`\`\`ts\n${"const value = compute();\n".repeat(80)}\`\`\`\n\nPlease fix it.`;
  const result = fitCouncilInput({ prompt }, 1_000, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.match(result.input.prompt, /\n```ts\n/);
  assert.match(result.input.prompt, /```\n\nPlease fix it\.$/);
  assert.match(result.input.prompt, MARKER);
});

test("Windows line endings still separate paragraphs, so the user's last request survives", () => {
  const prompt = `Intro.\r\n\r\n${"report line words ".repeat(60)}\r\n\r\nWhat next?`;
  const result = fitCouncilInput({ prompt }, 1_000, false);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.equal(result.fitting.fits, true);
  assert.match(result.input.prompt, /^Intro\.\r\n\r\n/);
  assert.match(result.input.prompt, /\r\n\r\nWhat next\?$/);
});

test("the report is always internally consistent: fits matches the limit and omitted characters add up", () => {
  const prompts = [
    "short",
    `A.\n\n${"middle paragraph ".repeat(40)}\n\nB?`,
    `Here is the agent report: ${"x y ".repeat(400)} What do you think?`,
    `> quoted ${"line\n> more ".repeat(100)}\nend?`,
    `${"no structure at all ".repeat(200)}`,
  ];
  const contexts = [undefined, "", `User: ${"a ".repeat(300)}\nAssistant: ${"b ".repeat(300)}`];
  for (const prompt of prompts) {
    for (const context of contexts) {
      for (const budget of [0, 300, 1_000, 5_000, 100_000]) {
        for (const hasTriage of [true, false]) {
          const input = context === undefined ? { prompt } : { prompt, context };
          const { input: out, fitting } = fitCouncilInput(input, budget, hasTriage);
          const label = JSON.stringify({ prompt: prompt.slice(0, 20), context: context?.slice(0, 10), budget, hasTriage });
          assert.equal(fitting.fittedPromptCharacters, out.prompt.length, label);
          assert.equal(fitting.fittedContextCharacters, out.context?.length ?? 0, label);
          assert.equal(fitting.fits, out.prompt.length + (out.context?.length ?? 0) <= fitting.estimatedSourceCharacterLimit, label);
          assert.equal(fitting.charactersOmitted, fitting.originalPromptCharacters + fitting.originalContextCharacters - fitting.fittedPromptCharacters - fitting.fittedContextCharacters, label);
          assert.ok(fitting.charactersOmitted >= 0, label);
        }
      }
    }
  }
});

// shortenMiddle() once cut by UTF-16 code unit, so emoji could be split into unpaired surrogates, which providers can
// reject and canonicalizeJson() throws on. Cuts now move inward instead.
test("shortening never splits a surrogate pair in the prompt or the context", () => {
  for (const budget of [600, 700, 800, 900, 1_000]) {
    for (const pad of [0, 1]) {
      const prompt = `Look at this.\n\n${"x".repeat(pad)}${"\u{1F600}".repeat(400)}\n\nWhat do you think?`;
      assert.equal(hasLoneSurrogate(fitCouncilInput({ prompt }, budget, false).input.prompt), false, `prompt ${budget}/${pad}`);
      const context = `User: ${"x".repeat(pad)}${"\u{1F600}".repeat(600)}`;
      assert.equal(hasLoneSurrogate(fitCouncilInput({ prompt: "Q?", context }, budget, false).input.context ?? ""), false, `context ${budget}/${pad}`);
    }
  }
});

// Claude Code closes a paste with the same id as the opening tag. The closing tag was once missed, so a long handover
// of short paragraphs was cut paragraph by paragraph, overran the limit, and Council planned nothing.
test("a paste whose closing tag carries an id is shortened as one block and fits", () => {
  const body = Array.from({ length: 120 }, (_, index) => `Line ${index}: a short point about the product.`).join("\n\n");
  const prompt = `I'm building this\n\n<pasted_content id="cf0b">\n${body}\n</pasted_content id="cf0b">`;
  const result = fitCouncilInput({ prompt }, 16_000, true);
  assert.equal(result.fitting.fits, true);
  assert.equal(result.fitting.promptBlocksShortened, 1);
  assert.match(result.input.prompt, /^I'm building this\n\n<pasted_content id="cf0b">\nLine 0:/);
  assert.match(result.input.prompt, /Line 119: a short point about the product\.\n<\/pasted_content id="cf0b">$/);
});
