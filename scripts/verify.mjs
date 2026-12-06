#!/usr/bin/env node
/**
 * pi-loop-coding verify command — runs the full machine-checkable suite.
 * Exists because the loop verify command is a plain argv array (no shell),
 * so chaining two tools requires a real executable. Prints a stable tail
 * that acceptance-criteria proof substrings can anchor on.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

function run(cmd, args) {
	const r = spawnSync(cmd, args, { cwd: root, encoding: "utf-8", shell: process.platform === "win32" });
	return { code: r.status ?? 1, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

let failed = false;

// 1. typecheck
const tsc = run("npx", ["tsc", "--noEmit"]);
process.stdout.write(tsc.out);
if (tsc.code !== 0) {
	console.error("tsc failed");
	failed = true;
} else {
	console.log("tsc-ok");
}

// 2. unit tests (node ≥22 runs .ts natively with type stripping) — ALL test
// files, not just one: a suite that silently skips files is false evidence.
const test = run("node", ["--test", join("state", "store.test.ts"), join("state", "git.test.ts"), join("review", "reviewer.test.ts"), join("persist", "projection.test.ts"), join("intent", "wrap.test.ts"), join("render", "loop-render.test.ts"), join("speech", "lint.test.ts")]);
process.stdout.write(test.out);
if (test.code !== 0) {
	console.error("tests failed");
	failed = true;
}

process.exit(failed ? 1 : 0);
