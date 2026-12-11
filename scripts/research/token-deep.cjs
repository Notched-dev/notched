// Deeper token analysis of Claude Code sessions, with what-if estimates. Prints totals only: never message, prompt or
// tool content. Complements token-baseline.cjs.
// usage: node scripts/research/token-deep.cjs <session.jsonl> [...]   (subagent logs next to each session are included)
const fs = require("fs");
const path = require("path");

// Relative price weights, in uncached-input-token equivalents (Anthropic list ratios).
const W = { input: 1, write5m: 1.25, write1h: 2, read: 0.1, output: 5 };
const CPT = 3.6; // characters per token, estimate
const sum = (a) => a.reduce((s, x) => s + x, 0);
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : 0; };
const k = (n) => `${Math.round(n / 1000).toLocaleString()}k`;
const M = (n) => `${(n / 1e6).toFixed(1)}M`;

function usageCost(u) {
  const w1h = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const w5m = u.cache_creation ? u.cache_creation.ephemeral_5m_input_tokens ?? 0 : u.cache_creation_input_tokens ?? 0;
  const thinking = u.output_tokens_details?.thinking_tokens ?? 0;
  return {
    input: (u.input_tokens ?? 0) * W.input, write5m: w5m * W.write5m, write1h: w1h * W.write1h,
    read: (u.cache_read_input_tokens ?? 0) * W.read, thinking: thinking * W.output, outputOther: ((u.output_tokens ?? 0) - thinking) * W.output,
  };
}
const total = (c) => sum(Object.values(c));

function readLines(file) {
  const out = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) { try { out.push(JSON.parse(line)); } catch { /* partial line */ } }
  return out;
}

function analyseMain(file) {
  const calls = []; // {ts, u, ctx}
  const seen = new Map();
  const items = []; // {kind, tokens, at}
  const prompts = []; // call index where a user prompt starts
  const compactions = [];
  const toolNames = new Map();
  const readCount = new Map();
  const outByTool = new Map();
  let textChars = 0;
  for (const e of readLines(file)) {
    if (e.isSidechain) continue;
    if (e.type === "assistant" && e.message?.id) {
      if (!seen.has(e.message.id)) { seen.set(e.message.id, calls.length); calls.push({ ts: Date.parse(e.timestamp), u: null }); }
      const c = calls[seen.get(e.message.id)];
      if (e.message.usage) c.u = e.message.usage;
      for (const b of e.message.content ?? []) {
        if (b.type === "tool_use") {
          toolNames.set(b.id, { name: b.name, file: b.input?.file_path });
          const chars = JSON.stringify(b.input ?? {}).length;
          outByTool.set(b.name, (outByTool.get(b.name) ?? 0) + chars);
          items.push({ kind: `call:${b.name}`, tokens: chars / CPT, at: calls.length });
        } else if (b.type === "text") { textChars += (b.text ?? "").length; items.push({ kind: "assistant:text", tokens: (b.text ?? "").length / CPT, at: calls.length }); }
      }
    } else if (e.type === "user" && e.message) {
      const content = e.message.content;
      if (Array.isArray(content) && content.some((b) => b.type === "tool_result")) {
        for (const b of content) {
          if (b.type !== "tool_result") continue;
          const t = toolNames.get(b.tool_use_id) ?? { name: "unknown" };
          const chars = typeof b.content === "string" ? b.content.length : sum((b.content ?? []).map((x) => (x.type === "text" ? (x.text ?? "").length : 0)));
          const item = { kind: `tool:${t.name.startsWith("mcp__") ? "mcp" : t.name}`, tokens: chars / CPT, at: calls.length };
          if (t.name === "Read" && t.file) { const n = (readCount.get(t.file) ?? 0) + 1; readCount.set(t.file, n); item.reread = n > 1; }
          items.push(item);
        }
      } else if (!e.isMeta && !e.isCompactSummary && !(typeof content === "string" && content.startsWith("This session is being continued"))) {
        prompts.push(calls.length);
      }
    } else if (e.type === "system" && e.subtype === "compact_boundary") compactions.push(calls.length);
  }
  const valid = calls.filter((c) => c.u);
  for (const c of valid) c.ctx = (c.u.input_tokens ?? 0) + (c.u.cache_creation_input_tokens ?? 0) + (c.u.cache_read_input_tokens ?? 0);
  return { calls: valid, items, prompts, compactions, outByTool, textChars };
}

function subagentCost(file) {
  const dir = path.join(path.dirname(file), path.basename(file, ".jsonl"), "subagents");
  let cost = 0, calls = 0, files = 0;
  const byType = new Map();
  if (!fs.existsSync(dir)) return { cost, calls, files, byType };
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    files += 1;
    const seen = new Map();
    for (const e of readLines(path.join(dir, f))) if (e.type === "assistant" && e.message?.usage) seen.set(e.message.id, e.message.usage);
    let type = "unknown";
    try { type = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.jsonl$/, ".meta.json")), "utf8")).agentType ?? type; } catch { /* no meta */ }
    const t = byType.get(type) ?? { agents: 0, calls: 0, cost: 0 };
    t.agents += 1;
    for (const u of seen.values()) { const c = total(usageCost(u)); cost += c; calls += 1; t.calls += 1; t.cost += c; }
    byType.set(type, t);
  }
  return { cost, calls, files, byType };
}

const files = process.argv.slice(2);
const agg = { input: 0, write5m: 0, write1h: 0, read: 0, thinking: 0, outputOther: 0 };
let sub = { cost: 0, calls: 0, files: 0 };
const subTypes = new Map();
const writeClass = { start: 0, compaction: 0, idle5m: 0, idle1h: 0, otherRebuild: 0, incremental: 0 };
const writeCount = { start: 0, compaction: 0, idle5m: 0, idle1h: 0, otherRebuild: 0 };
const gaps = { over5m: 0, over1h: 0 };
const bases = [], promptCosts = [], callsPerPrompt = [], promptStartCtx = [];
const outTool = new Map();
let textTok = 0;
const toolStats = new Map();
const whatIf = { clearEvery: 0, clearOver150k: 0, compactAt150k: 0, compactAt250k: 0, cap2k: 0, cap5k: 0, noRereads: 0, bashCap2k: 0 };
let readTotalTokens = 0, callsTotal = 0, compactionsTotal = 0;

for (const file of files) {
  const r = analyseMain(file);
  const s = subagentCost(file); sub.cost += s.cost; sub.calls += s.calls; sub.files += s.files;
  for (const [type, t] of s.byType) {
    const a = subTypes.get(type) ?? { agents: 0, calls: 0, cost: 0 };
    a.agents += t.agents; a.calls += t.calls; a.cost += t.cost;
    subTypes.set(type, a);
  }
  callsTotal += r.calls.length; compactionsTotal += r.compactions.length;
  for (const [name, chars] of r.outByTool) outTool.set(name, (outTool.get(name) ?? 0) + chars / CPT);
  textTok += r.textChars / CPT;
  const compactSet = new Set(r.compactions);
  // Per call cost, cache write classes, and gaps.
  r.calls.forEach((c, i) => {
    const cost = usageCost(c.u);
    for (const key of Object.keys(agg)) agg[key] += cost[key];
    readTotalTokens += c.u.cache_read_input_tokens ?? 0;
    const writeCost = cost.write5m + cost.write1h;
    const writeTok = c.u.cache_creation_input_tokens ?? 0;
    const gap = i > 0 ? c.ts - r.calls[i - 1].ts : Infinity;
    if (gap > 5 * 60e3) gaps.over5m += 1;
    if (gap > 60 * 60e3) gaps.over1h += 1;
    if (writeTok > 0.5 * c.ctx && writeTok > 10_000) {
      const afterCompaction = [...compactSet].some((x) => x <= i && x > i - 3);
      const cls = i === 0 ? "start" : afterCompaction ? "compaction" : gap > 60 * 60e3 ? "idle1h" : gap > 5 * 60e3 ? "idle5m" : "otherRebuild";
      writeClass[cls] += writeCost; writeCount[cls] += 1;
    } else writeClass.incremental += writeCost;
  });
  // Base context: first call after start and after each compaction.
  for (const at of [0, ...r.compactions]) if (r.calls[at]) bases.push(r.calls[at].ctx);
  const base = q(bases, 0.5) || 40_000;
  // Per prompt.
  const starts = [...r.prompts].filter((p) => p < r.calls.length);
  starts.forEach((p, n) => {
    const end = starts[n + 1] ?? r.calls.length;
    const slice = r.calls.slice(p, end);
    if (!slice.length) return;
    promptCosts.push(sum(slice.map((c) => total(usageCost(c.u)))));
    callsPerPrompt.push(slice.length);
    promptStartCtx.push(slice[0].ctx);
    // What-if: /clear before this prompt. Calls read base + their own growth instead of everything carried in.
    const startCtx = slice[0].ctx;
    for (const c of slice) {
      const carried = Math.min(startCtx, c.ctx);
      const saved = Math.max(0, carried - base);
      whatIf.clearEvery += saved * W.read;
      if (startCtx > 150_000) whatIf.clearOver150k += saved * W.read;
    }
  });
  // What-if: compact automatically whenever the context passes T, down to base + 15k.
  for (const [T, key] of [[150_000, "compactAt150k"], [250_000, "compactAt250k"]]) {
    let removed = 0, prev = 0, extra = 0, saved = 0;
    for (const c of r.calls) {
      if (c.ctx < prev * 0.6) removed = 0; // a real compaction happened
      prev = c.ctx;
      const sim = c.ctx - removed;
      if (sim > T) { removed += sim - (base + 15_000); extra += 1; }
      saved += Math.min(removed, c.ctx) * W.read;
    }
    // Each extra compaction costs about one read of T plus a 5k summary written as output.
    whatIf[key] += saved - extra * (T * W.read + 5_000 * W.output);
  }
  // What-if: cap tool results; drop re-reads of the same file.
  const bounds = [...r.compactions, r.calls.length].sort((a, b) => a - b);
  for (const it of r.items) {
    const end = bounds.find((b) => b > it.at) ?? r.calls.length;
    const later = Math.max(0, end - it.at);
    if (it.kind.startsWith("tool:")) {
      const t = toolStats.get(it.kind) ?? { n: 0, tokens: 0, carry: 0, over2k: 0 };
      t.n += 1; t.tokens += it.tokens; t.carry += it.tokens * later; if (it.tokens > 2000) t.over2k += 1;
      toolStats.set(it.kind, t);
      whatIf.cap2k += Math.max(0, it.tokens - 2000) * later * W.read;
      whatIf.cap5k += Math.max(0, it.tokens - 5000) * later * W.read;
      if (it.kind === "tool:Bash") whatIf.bashCap2k += Math.max(0, it.tokens - 2000) * later * W.read;
      if (it.reread) whatIf.noRereads += it.tokens * later * W.read;
    }
  }
}

const mainCost = total(agg);
const all = mainCost + sub.cost;
const pct = (x, of = all) => `${((100 * x) / of).toFixed(1)}%`;
console.log(`sessions: ${files.length}; main-thread API calls: ${callsTotal}; compactions: ${compactionsTotal}; subagent logs: ${sub.files} (${sub.calls} calls)`);
console.log(`\n== Where the cost goes (price-weighted, main thread + subagents) ==`);
console.log(`cache reads ${pct(agg.read)} | cache writes 1h ${pct(agg.write1h)} | cache writes 5m ${pct(agg.write5m)} | output: thinking ${pct(agg.thinking)}, other ${pct(agg.outputOther)} | uncached input ${pct(agg.input)} | subagents ${pct(sub.cost)}`);
for (const [type, t] of [...subTypes.entries()].sort((a, b) => b[1].cost - a[1].cost)) console.log(`  subagent ${type}: ${t.agents} agents, ${t.calls} calls, ${pct(t.cost)} of all cost`);
console.log(`\n== Cache writes: why the prefix was written ==`);
const wAll = sum(Object.values(writeClass));
for (const [cls, v] of Object.entries(writeClass)) console.log(`${cls.padEnd(13)} ${pct(v, wAll).padStart(6)} of writes (${pct(v)} of all cost)${writeCount[cls] !== undefined ? `, ${writeCount[cls]} full rewrites` : ""}`);
console.log(`gaps between calls: ${gaps.over5m} over 5 min, ${gaps.over1h} over 1 hour`);
console.log(`\n== Output, estimated by what the agent wrote ==`);
const outRows = [...outTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
console.log(`visible text ${k(textTok)} | ` + outRows.map(([n, t]) => `${n.startsWith("mcp__") ? "mcp" : n} ${k(t)}`).join(" | "));
console.log(`\n== Context ==`);
console.log(`base context after start or compaction (system prompt, tools, memory): median ${k(q(bases, 0.5))}, min ${k(Math.min(...bases))}, max ${k(Math.max(...bases))}`);
console.log(`context when a prompt arrives: median ${k(q(promptStartCtx, 0.5))}, p90 ${k(q(promptStartCtx, 0.9))}`);
console.log(`calls per prompt: median ${q(callsPerPrompt, 0.5)}, p90 ${q(callsPerPrompt, 0.9)}, max ${Math.max(...callsPerPrompt)}`);
const sortedCosts = [...promptCosts].sort((a, b) => b - a);
console.log(`prompts: ${promptCosts.length}; the costliest 10% of prompts are ${pct(sum(sortedCosts.slice(0, Math.ceil(sortedCosts.length / 10))), mainCost)} of main-thread cost; the cheapest half ${pct(sum(sortedCosts.slice(Math.floor(sortedCosts.length / 2))), mainCost)}`);
console.log(`\n== Tool results ==`);
for (const [name, t] of [...toolStats.entries()].sort((a, b) => b[1].carry - a[1].carry).slice(0, 10)) {
  console.log(`${name.padEnd(16)} n=${String(t.n).padStart(5)} added=${k(t.tokens).padStart(6)} avg=${String(Math.round(t.tokens / t.n)).padStart(5)} over 2k=${String(t.over2k).padStart(4)} re-read cost ${pct(t.carry * W.read)}`);
}
console.log(`\n== What-if: share of all cost saved (estimates; reads only unless noted) ==`);
console.log(`/clear before every prompt (upper bound)                   ${pct(whatIf.clearEvery)}`);
console.log(`/clear before prompts arriving with over 150k of context   ${pct(whatIf.clearOver150k)}`);
console.log(`auto-compact at 250k down to ~base+15k (minus its own cost) ${pct(whatIf.compactAt250k)}`);
console.log(`auto-compact at 150k down to ~base+15k (minus its own cost) ${pct(whatIf.compactAt150k)}`);
console.log(`cap every tool result at 2k tokens                         ${pct(whatIf.cap2k)}`);
console.log(`cap every tool result at 5k tokens                         ${pct(whatIf.cap5k)}`);
console.log(`cap Bash results at 2k tokens                              ${pct(whatIf.bashCap2k)}`);
console.log(`never re-read a file already read                          ${pct(whatIf.noRereads)}`);
console.log(`avoid every idle and unexplained full prefix rewrite        ${pct(writeClass.idle5m + writeClass.idle1h + writeClass.otherRebuild)}`);
