// Where Claude Code's tokens go, from session transcripts (~/.claude/projects/<project>/*.jsonl). Prints totals only:
// never message, prompt or tool content. A baseline for measuring context size.
// usage: node scripts/research/token-baseline.cjs <transcript.jsonl> [...]
const fs = require("fs");
const readline = require("readline");

// Relative price weights (Anthropic list prices: cache write 1.25x input, cache read 0.1x, output 5x).
const W = { input: 1, write: 1.25, read: 0.1, output: 5 };
const CHARS_PER_TOKEN = 3.6;

function textSize(content) {
  if (typeof content === "string") return { chars: content.length, images: 0 };
  if (!Array.isArray(content)) return { chars: 0, images: 0 };
  let chars = 0, images = 0;
  for (const block of content) {
    if (block?.type === "text") chars += (block.text ?? "").length;
    else if (block?.type === "image") images += 1;
    else if (block?.type === "tool_result") { const inner = textSize(block.content); chars += inner.chars; images += inner.images; }
  }
  return { chars, images };
}

async function analyse(path) {
  const usageById = new Map(); // message id -> usage (last seen)
  const callOrder = []; // message ids in order
  const toolNames = new Map(); // tool_use id -> name
  const items = []; // {kind, chars, images, callIndex}
  const compactions = [];
  const promptStarts = new Set(); // call index of the first call after each user prompt
  const readsByPath = new Map();
  let toolUseInputChars = 0, thinkingChars = 0, assistantTextChars = 0;
  const rl = readline.createInterface({ input: fs.createReadStream(path), crlfDelay: Infinity });
  for await (const line of rl) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    if (e.type === "assistant" && e.message?.id) {
      if (!usageById.has(e.message.id)) callOrder.push(e.message.id);
      if (e.message.usage) usageById.set(e.message.id, e.message.usage);
      for (const b of e.message.content ?? []) {
        if (b.type === "tool_use") {
          toolNames.set(b.id, b.name);
          const inputChars = JSON.stringify(b.input ?? {}).length;
          toolUseInputChars += inputChars;
          const tname = b.name.startsWith("mcp__") ? `mcp:${b.name.split("__")[1]?.slice(0, 18)}` : b.name;
          items.push({ kind: `call:${tname}`, chars: inputChars, images: 0, callIndex: callOrder.length });
          if (b.name === "Read" && b.input?.file_path) readsByPath.set(b.input.file_path, (readsByPath.get(b.input.file_path) ?? 0) + 1);
        } else if (b.type === "thinking") thinkingChars += (b.thinking ?? "").length;
        else if (b.type === "text") { assistantTextChars += (b.text ?? "").length; items.push({ kind: "assistant:text", chars: (b.text ?? "").length, images: 0, callIndex: callOrder.length }); }
      }
    } else if (e.type === "user" && e.message) {
      const content = e.message.content;
      if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
        for (const b of content) {
          if (b.type !== "tool_result") continue;
          const size = textSize(b.content);
          const tool = toolNames.get(b.tool_use_id) ?? "unknown";
          const name = tool.startsWith("mcp__") ? `mcp:${tool.split("__")[1]?.slice(0, 18)}` : tool;
          items.push({ kind: `tool:${name}`, chars: size.chars, images: size.images, callIndex: callOrder.length, error: Boolean(b.is_error) });
        }
      } else {
        const size = textSize(content);
        const compactSummary = e.isCompactSummary || (typeof content === "string" && content.startsWith("This session is being continued"));
        items.push({ kind: compactSummary ? "compact-summary" : e.isMeta ? "user:meta" : "user:prompt", chars: size.chars, images: size.images, callIndex: callOrder.length });
        if (!e.isMeta && !compactSummary) promptStarts.add(callOrder.length);
      }
    } else if (e.type === "attachment" && e.attachment) {
      const a = e.attachment;
      if (a.type === "hook_success" || a.type === "hook_non_blocking_error") {
        const src = /notched/i.test(String(a.command ?? "")) ? "notched" : "other";
        items.push({ kind: `hook:${src}:${a.hookEvent}:${a.type === "hook_success" ? "ok" : "err"}`, chars: String(a.stdout ?? "").length + String(a.stderr ?? "").length, images: 0, callIndex: callOrder.length });
        continue;
      }
      const chars = JSON.stringify(a).length;
      items.push({ kind: `attach:${a.type}`, chars, images: 0, callIndex: callOrder.length });
    } else if (e.type === "system") {
      if (e.subtype === "compact_boundary") compactions.push(callOrder.length);
      if (e.hookAdditionalContext) items.push({ kind: "hook:additionalContext", chars: String(e.hookAdditionalContext).length, images: 0, callIndex: callOrder.length });
    }
  }
  return { usageById, callOrder, items, compactions, promptStarts, readsByPath, toolUseInputChars, thinkingChars, assistantTextChars };
}

(async () => {
  const totals = { input: 0, write: 0, read: 0, output: 0, calls: 0 };
  const byKind = new Map();
  let maxContext = 0;
  const contexts = [];
  const promptStartContexts = [];
  let carriedIn = 0, contextRead = 0;
  let rereads = 0, rereadFiles = 0, compactionsTotal = 0, carryTotal = 0;
  let tuChars = 0, thChars = 0, atChars = 0;
  for (const path of process.argv.slice(2)) {
    const r = await analyse(path);
    compactionsTotal += r.compactions.length;
    tuChars += r.toolUseInputChars; thChars += r.thinkingChars; atChars += r.assistantTextChars;
    let startContext = 0;
    for (const [index, id] of r.callOrder.entries()) {
      const u = r.usageById.get(id); if (!u) continue;
      const here = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      if (r.promptStarts.has(index)) { startContext = here; promptStartContexts.push(here); }
      // What was already in context when this call's prompt arrived, and is read again now.
      carriedIn += Math.min(startContext, here); contextRead += here;
      totals.calls += 1;
      totals.input += u.input_tokens ?? 0;
      totals.write += u.cache_creation_input_tokens ?? 0;
      totals.read += u.cache_read_input_tokens ?? 0;
      totals.output += u.output_tokens ?? 0;
      const ctx = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      contexts.push(ctx); maxContext = Math.max(maxContext, ctx);
    }
    // Carry: an item's tokens are re-read on every later call until the next compaction.
    const bounds = [...r.compactions, r.callOrder.length].sort((a, b) => a - b);
    for (const item of r.items) {
      const end = bounds.find((b) => b > item.callIndex) ?? r.callOrder.length;
      const laterCalls = Math.max(0, end - item.callIndex);
      const tokens = item.chars / CHARS_PER_TOKEN;
      const k = byKind.get(item.kind) ?? { n: 0, chars: 0, images: 0, carry: 0, big: 0, errors: 0 };
      k.n += 1; k.chars += item.chars; k.images += item.images; k.carry += tokens * laterCalls; if (item.chars > 20000) k.big += 1; if (item.error) k.errors += 1;
      byKind.set(item.kind, k);
      carryTotal += tokens * laterCalls;
    }
    for (const count of r.readsByPath.values()) if (count > 1) { rereadFiles += 1; rereads += count - 1; }
  }
  const weighted = { input: totals.input * W.input, write: totals.write * W.write, read: totals.read * W.read, output: totals.output * W.output };
  const wsum = Object.values(weighted).reduce((a, b) => a + b, 0);
  const pct = (x) => `${((100 * x) / wsum).toFixed(1)}%`;
  contexts.sort((a, b) => a - b);
  console.log(`API calls: ${totals.calls}; compactions: ${compactionsTotal}`);
  console.log(`tokens: uncached input ${totals.input.toLocaleString()}, cache write ${totals.write.toLocaleString()}, cache read ${totals.read.toLocaleString()}, output ${totals.output.toLocaleString()}`);
  console.log(`share of price-weighted cost: uncached ${pct(weighted.input)}, cache write ${pct(weighted.write)}, cache read ${pct(weighted.read)}, output ${pct(weighted.output)}`);
  console.log(`context per call: median ${contexts[Math.floor(contexts.length / 2)]?.toLocaleString()}, p90 ${contexts[Math.floor(contexts.length * 0.9)]?.toLocaleString()}, max ${maxContext.toLocaleString()}`);
  console.log(`assistant-written: tool inputs ${Math.round(tuChars / CHARS_PER_TOKEN).toLocaleString()} tok, thinking ${Math.round(thChars / CHARS_PER_TOKEN).toLocaleString()} tok, visible text ${Math.round(atChars / CHARS_PER_TOKEN).toLocaleString()} tok`);
  console.log(`Read: ${rereads} re-reads of ${rereadFiles} files`);
  promptStartContexts.sort((a, b) => a - b);
  console.log(`prompts: ${promptStartContexts.length}; context when a prompt arrives: median ${promptStartContexts[Math.floor(promptStartContexts.length / 2)]?.toLocaleString()}`);
  console.log(`share of all context read that was already there when its prompt arrived: ${((100 * carriedIn) / Math.max(1, contextRead)).toFixed(1)}%`);
  console.log(`estimated items carried ${(carryTotal / 1e6).toFixed(0)}M tokens of ${(totals.read / 1e6).toFixed(0)}M cache reads (the rest: system prompt and tool definitions not in the transcript)`);
  console.log(`\ncontext items by kind (est. tokens added; carry = est. tokens re-read on later calls until compaction):`);
  const rows = [...byKind.entries()].sort((a, b) => b[1].carry - a[1].carry).slice(0, 28);
  for (const [kind, k] of rows) {
    console.log(`${kind.padEnd(34)} n=${String(k.n).padStart(5)}  added=${String(Math.round(k.chars / CHARS_PER_TOKEN)).padStart(9)}  avg=${String(Math.round(k.chars / CHARS_PER_TOKEN / k.n)).padStart(6)}  carry=${(k.carry / 1e6).toFixed(1).padStart(7)}M (${((100 * k.carry) / carryTotal).toFixed(1).padStart(4)}%)  >20k chars=${k.big}${k.images ? `  images=${k.images}` : ""}${k.errors ? `  errors=${k.errors}` : ""}`);
  }
})();
