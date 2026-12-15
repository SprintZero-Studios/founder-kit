#!/usr/bin/env node
// @ts-check
// FounderOS hooks entry point: `node report.mjs <subcommand> [arg]` with the hook input on stdin.
// Always exits 0, within the subcommand's deadline, and prints nothing except the
// session-start handoff block (spec §3.1).
import { deadlineFor, runHook } from "./lib/hooks.mjs";

const MAX_STDIN = 1024 * 1024;
const debug = process.env.FOUNDEROS_HOOKS_DEBUG === "1";

/** @param {unknown} err */
function quit(err) {
  // stderr only in debug mode, and never more than the error class: messages could carry data.
  if (err && debug) process.stderr.write(`founderos-hooks: ${err instanceof Error ? err.name : "error"}\n`);
  process.exit(0);
}

process.on("uncaughtException", quit);
process.on("unhandledRejection", quit);

/** @returns {Promise<string>} */
function readStdin() {
  return new Promise((resolve) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    process.stdin.on("data", (/** @type {Buffer} */ chunk) => {
      size += chunk.length;
      if (size > MAX_STDIN) {
        process.stdin.destroy();
        resolve("");
        return;
      }
      chunks.push(chunk);
    });
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const [sub = "", arg] = process.argv.slice(2);
  // Counted from process start, so Node's own startup is inside the deadline.
  const startedAt = Date.now() - Math.ceil(process.uptime() * 1000);
  const left = deadlineFor(sub) - Math.ceil(process.uptime() * 1000);
  setTimeout(() => process.exit(0), Math.max(0, left)).unref();
  const deadlineAt = Date.now() + Math.max(0, left);

  const raw = await readStdin();
  /** @type {unknown} */
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  const out = await runHook(sub, arg, input, process.env, deadlineAt, startedAt);
  if (out) await new Promise((resolve) => process.stdout.write(out + "\n", resolve));
}

main().then(() => process.exit(0), quit);
