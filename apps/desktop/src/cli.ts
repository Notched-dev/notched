import { startNotchedServer } from "./server.js";

const port = Number(process.env.PORT ?? 4173);
const handle = await startNotchedServer({ port: Number.isInteger(port) ? port : 4173 });

process.stdout.write(
  [
    `Notched Desktop (local only)  ${handle.origin}`,
    `Project: ${handle.summary.projectRoot}`,
    `Notched: ${handle.summary.notchedRoot}`,
    "Loopback only. Reads this machine's Notched records; every write is previewed and confirmed.",
    "Press Ctrl+C to stop.",
    "",
  ].join("\n"),
);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  process.stdout.write(`[desktop] stopping (${signal})…\n`);
  await handle.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
