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

// 3. every commit message in history conforms to conventional commits —
// the same rules the commit tool enforces, applied to the past. Printed as
// named output so acceptance proofs can anchor on it.
const log = run("git", ["log", "--format=%s"]);
if (log.code !== 0) {
	console.error("git log failed");
	failed = true;
} else {
	const types = "(?:feat|fix|docs|dx|style|refactor|perf|test|workflow|build|ci|chore|types|wip|release)";
	const subjects = log.out.split("\n").filter((l) => l.trim());
	const bad = subjects.filter((s) => {
		const m = s.match(new RegExp(`^${types}(\\(.+\\))?: (.*)$`));
		if (!m) return true;
		if (!m[2] || m[2].length > 50) return true;
		// same rule as the hook and the plugin: only the subject's opening
		// letter is policed — proper nouns mid-subject are legitimate
		if (/^[A-Z]/.test(m[2])) return true;
		return false;
	});
	if (bad.length > 0) {
		console.error(`commit messages violating the format (${bad.length}):`);
		for (const b of bad.slice(0, 10)) console.error(`  ✘ ${b}`);
		failed = true;
	} else {
		console.log(`commit messages conform: all ${subjects.length} pass`);
	}
}

process.exit(failed ? 1 : 0);
