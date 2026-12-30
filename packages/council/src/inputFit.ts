const MIN_RETAINED_BLOCK_CHARACTERS = 160;
/**
 * The most of a budget that sizes the request and conversation. A budget above it is room for the answers: when the text
 * grew with every raise, each raise used up part of itself.
 */
const SOURCE_BUDGET_TOKENS = 16_000;

export interface CouncilInputFitting {
  originalPromptCharacters: number;
  fittedPromptCharacters: number;
  originalContextCharacters: number;
  fittedContextCharacters: number;
  promptBlocksShortened: number;
  conversationMessagesDropped: number;
  charactersOmitted: number;
  estimatedSourceCharacterLimit: number;
  fits: boolean;
}

export interface FittedCouncilInput {
  input: { prompt: string; context?: string };
  fitting: CouncilInputFitting;
}

/** Keep the user's request readable while bounding its repeated cost across triage, members, and the merge. */
export function fitCouncilInput(input: { prompt: string; context?: string }, maxTotalTokens: number, hasTriage: boolean): FittedCouncilInput {
  const originalPromptCharacters = input.prompt.length;
  const originalContextCharacters = input.context?.length ?? 0;
  const callCount = 4 + (hasTriage ? 1 : 0);
  // Reserve 60% of the Council token budget for system prompts, member output, retry/merge overhead and estimation error.
  const characters = (tokens: number) => Math.max(64, Math.floor((tokens * 0.4 / callCount) * 4));
  const estimatedSourceCharacterLimit = characters(Math.min(maxTotalTokens, SOURCE_BUDGET_TOKENS));
  let prompt = input.prompt;
  let context = input.context ?? "";
  let conversationMessagesDropped = 0;
  let promptBlocksShortened = 0;

  // Preserve the newest conversation turns first. Do not interpret arbitrary context paragraphs as separate turns.
  const messages = splitConversation(context);
  while (messages.length > 1 && prompt.length + messages.join("\n").length > estimatedSourceCharacterLimit) {
    const removed = messages.shift()!;
    conversationMessagesDropped++;
  }
  context = messages.join("\n");

  // Only shorten identifiable pasted/report blocks. The first and last prompt paragraphs (often the user's framing
  // and actual question) remain intact. Every cut keeps both ends and reports its omitted character count.
  const spans = pastedSpans(prompt);
  for (const span of spans.sort((a, b) => b.start - a.start)) {
    const excess = prompt.length + context.length - estimatedSourceCharacterLimit;
    if (excess <= 0) break;
    const block = prompt.slice(span.start, span.end);
    const target = Math.max(MIN_RETAINED_BLOCK_CHARACTERS, block.length - excess);
    if (target >= block.length) continue;
    const shortened = shortenMiddle(block, target);
    if (shortened.omitted === 0) continue;
    prompt = `${prompt.slice(0, span.start)}${shortened.text}${prompt.slice(span.end)}`;
    promptBlocksShortened++;
  }

  // If the latest retained context turn is itself a long pasted report, preserve its beginning and end too.
  const contextExcess = prompt.length + context.length - estimatedSourceCharacterLimit;
  if (contextExcess > 0 && context.length > MIN_RETAINED_BLOCK_CHARACTERS) {
    const shortened = shortenMiddle(context, Math.max(MIN_RETAINED_BLOCK_CHARACTERS, context.length - contextExcess));
    context = shortened.text;
  }

  // What cannot be shortened (the user's own long request) may use the whole budget's share before it is refused.
  const fits = prompt.length + context.length <= characters(maxTotalTokens);
  const fitting: CouncilInputFitting = {
    originalPromptCharacters,
    fittedPromptCharacters: prompt.length,
    originalContextCharacters,
    fittedContextCharacters: context.length,
    promptBlocksShortened,
    conversationMessagesDropped,
    charactersOmitted: originalPromptCharacters + originalContextCharacters - prompt.length - context.length,
    estimatedSourceCharacterLimit,
    fits,
  };
  return { input: { prompt, ...(context ? { context } : {}) }, fitting };
}

function splitConversation(value: string): string[] {
  if (!value) return [];
  const chunks: string[] = [];
  let current: string[] = [];
  for (const line of value.split(/\r?\n/)) {
    if (/^(?:user|assistant|human|agent|codex|claude|deepseek|jev)(?:\s+[^:]*)?:/i.test(line) && current.length) {
      chunks.push(current.join("\n"));
      current = [];
    }
    current.push(line);
  }
  if (current.length) chunks.push(current.join("\n"));
  return chunks;
}

interface TextSpan { start: number; end: number }

function pastedSpans(text: string): TextSpan[] {
  const spans: TextSpan[] = [];
  const add = (start: number, end: number) => { if (end > start) spans.push({ start, end }); };

  // Claude Code repeats the opening tag's attributes on the closing tag (</pasted_content id="…">), so accept them there.
  for (const match of text.matchAll(/<pasted_content\b[^>]*>([\s\S]*?)<\/pasted_content\b[^>]*>/gi)) {
    const full = match[0];
    const body = match[1] ?? "";
    const bodyOffset = full.indexOf(body);
    add(match.index! + bodyOffset, match.index! + bodyOffset + body.length);
  }
  for (const match of text.matchAll(/```[\s\S]*?```/g)) {
    const full = match[0];
    const firstNewline = full.indexOf("\n");
    const lastFence = full.lastIndexOf("```");
    if (firstNewline >= 0 && lastFence > firstNewline) add(match.index! + firstNewline + 1, match.index! + lastFence);
  }

  const lines = [...text.matchAll(/[^\n]*(?:\n|$)/g)].filter((match) => match[0].length > 0);
  let quoteStart: number | undefined;
  let quoteEnd = 0;
  for (const line of lines) {
    if (/^\s*>/.test(line[0])) { quoteStart ??= line.index!; quoteEnd = line.index! + line[0].length; }
    else if (quoteStart !== undefined) { add(quoteStart, quoteEnd); quoteStart = undefined; }
  }
  if (quoteStart !== undefined) add(quoteStart, quoteEnd);

  const paragraphs: TextSpan[] = [];
  const paragraphPattern = /[^\r\n](?:[\s\S]*?[^\r\n])?(?=\r?\n\s*\r?\n|$)/g;
  for (const match of text.matchAll(paragraphPattern)) {
    const value = match[0];
    if (value.trim()) paragraphs.push({ start: match.index!, end: match.index! + value.length });
  }
  const lastParagraph = paragraphs.length - 1;
  paragraphs.forEach((paragraph, index) => {
    const body = text.slice(paragraph.start, paragraph.end);
    const explicit = /(?:pasted\s+(?:report|text)|(?:agent|claude|deepseek)\s+(?:report|summary)|here(?:'s| is)\s+(?:the\s+)?(?:report|summary))/i.exec(body);
    if (index > 0 && index < lastParagraph && body.length >= 300) add(paragraph.start, paragraph.end);
    else if (explicit && index < lastParagraph && !/<pasted_content\b/i.test(body)) add(paragraph.start + explicit.index! + explicit[0].length, paragraph.end);
  });

  // Some pasted text arrives as one unmarked paragraph. When it has a clear report lead-in and a short ending,
  // treat only the material between those user-authored edges as the pasted block.
  if (spans.length === 0 && text.length > 1_000) {
    const lead = /^\s*(?:here is (?:the )?(?:agent )?report|pasted (?:agent )?report|(?:agent|claude|deepseek) report|report follows)\s*[:—-]\s*/i.exec(text);
    const tail = /\s+(?:my question(?: is)?\s*:|for this task\s*,|so where do we go next\?|what should i do next\?|what do you think\?|please (?:implement|build|change|fix|document)\b|implement recommendation \d+ only\b)[\s\S]*$/i.exec(text);
    if (lead && tail && tail.index! > lead[0].length + 300) add(lead[0].length, tail.index!);
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: TextSpan[] = [];
  for (const span of spans) {
    const previous = nonOverlapping.at(-1);
    if (previous && span.start < previous.end) {
      if (span.end > previous.end) previous.end = span.end;
    } else nonOverlapping.push({ ...span });
  }
  return nonOverlapping;
}

function shortenMiddle(value: string, maxCharacters: number): { text: string; omitted: number } {
  if (value.length <= maxCharacters) return { text: value, omitted: 0 };
  let omitted = value.length - maxCharacters;
  for (let iteration = 0; iteration < 10; iteration++) {
    const marker = omissionMarker(omitted);
    const retained = Math.max(0, maxCharacters - marker.length);
    const start = Math.ceil(retained / 2);
    const end = Math.floor(retained / 2);
    const nextOmitted = value.length - start - end;
    if (nextOmitted === omitted) return joinCut(value, start, end);
    omitted = nextOmitted;
  }
  const marker = omissionMarker(omitted);
  const retained = Math.max(0, maxCharacters - marker.length);
  return joinCut(value, Math.ceil(retained / 2), Math.floor(retained / 2));
}

/**
 * Keeps `start` characters from the front and `end` from the back, with the marker between. A cut never splits a
 * surrogate pair (an emoji, for example): it moves one unit inward, so the text only gets shorter.
 */
function joinCut(value: string, start: number, end: number): { text: string; omitted: number } {
  const isHigh = (code: number) => code >= 0xd800 && code <= 0xdbff;
  const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
  if (start > 0 && isHigh(value.charCodeAt(start - 1))) start -= 1;
  if (end > 0 && isLow(value.charCodeAt(value.length - end))) end -= 1;
  const omitted = value.length - start - end;
  return { text: `${value.slice(0, start)}${omissionMarker(omitted)}${end ? value.slice(-end) : ""}`, omitted };
}

function omissionMarker(characters: number): string {
  return `[... ${characters} characters left out by Notched ...]`;
}
