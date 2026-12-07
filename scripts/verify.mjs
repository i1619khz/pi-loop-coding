#!/usr/bin/env node
/**
 * pi-loop-coding verify command — runs the full machine-checkable suite.
 * Exists because the loop verify command is a plain argv array (no shell),
 * so chaining two tools requires a real executable. Prints a stable tail
 * that acceptance-criteria proof substrings can anchor on.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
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

// 2. unit tests (node ≥22 runs .ts natively with type stripping) — every
// test file found on disk, never a hand-written list: a list is exactly how
// new test files get silently skipped, and a suite that skips files is
// false evidence.
const testFiles = readdirSync(join(root, "tests"))
	.filter((f) => f.endsWith(".test.ts"))
	.sort()
	.map((f) => join("tests", f));
if (testFiles.length === 0) {
	console.error("no test files found — a suite that runs nothing is false evidence");
	failed = true;
}
const test = run("node", ["--test", ...testFiles]);
process.stdout.write(test.out);
if (test.code !== 0) {
	console.error("tests failed");
	failed = true;
}

// 3. every commit message in history conforms to conventional commits —
// the same rules the commit tool enforces, applied to the past. Printed as
// named output so acceptance proofs can anchor on it.
const log = run("git", ["log", "--format=%s%x1f%b%x1e"]);
if (log.code !== 0) {
	console.error("git log failed");
	failed = true;
} else {
	const types = "(?:feat|fix|docs|dx|style|refactor|perf|test|workflow|build|ci|chore|types|wip|release)";
	const records = log.out.split("\x1e").filter((r) => r.trim());
	const bad = [];
	for (const rec of records) {
		const [s, body] = rec.split("\x1f");
		const subj = (s ?? "").trim();
		if (!subj) continue;
		const m = subj.match(new RegExp(`^${types}(\\(.+\\))?: (.*)$`));
		if (!m) {
			bad.push(subj);
			continue;
		}
		// scope is mandatory — user ruling, stricter than vue
		if (!m[1] || /[A-Z\s]/.test(m[1])) {
			bad.push(subj);
			continue;
		}
		if (!m[2] || m[2].length > 50) {
			bad.push(subj);
			continue;
		}
		// same rule as the hook and the plugin: only the subject's opening
		// letter is policed — proper nouns mid-subject are legitimate
		if (/^[A-Z]/.test(m[2])) {
			bad.push(subj);
			continue;
		}
		// body discipline: every content line must be a dash bullet
		const bodyLines = (body ?? "").split("\n").filter((l) => l.trim());
		if (bodyLines.some((l) => !l.trim().startsWith("- "))) {
			bad.push(subj);
			continue;
		}
	}
	const subjects = records.map((r) => (r.split("\x1f")[0] ?? "").trim()).filter(Boolean);
	if (bad.length > 0) {
		console.error(`commit messages violating the format (${bad.length}):`);
		for (const b of bad.slice(0, 10)) console.error(`  ✘ ${b}`);
		failed = true;
	} else {
		console.log(`commit messages conform: all ${subjects.length} pass`);
	}
}

// 4. oxlint + oxfmt — a config nobody runs is no config (project lesson).
// Both print stable named tails so acceptance proofs can anchor on them.
{
	const lint = run("npx", ["oxlint"]);
	if (lint.code !== 0) {
		process.stdout.write(lint.out.split("\n").slice(0, 30).join("\n"));
		console.error("oxlint failed");
		failed = true;
	} else {
		console.log("oxlint clean");
	}
	const fmt = run("npx", ["oxfmt", "--check", "."]);
	if (fmt.code !== 0) {
		console.error("oxfmt check failed — run: npx oxfmt .");
		failed = true;
	} else {
		console.log("oxfmt clean");
	}
}

// 5. structure conformity — sources under src/, tests under tests/, nothing
// stray at the root. Named output so acceptance proofs can anchor on it.
{
	const fs = await import("node:fs");
	const rootEntries = fs.readdirSync(root);
	const badSources = rootEntries.filter((e) => e.endsWith(".ts") && e !== "src");
	const strayTests = [];
	function walk(dir, rel) {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			if (e.name === "node_modules" || e.name === ".git") continue;
			const p = join(rel, e.name);
			if (e.isDirectory()) walk(join(dir, e.name), p);
			else if (e.name.endsWith(".test.ts") && !rel.startsWith("tests")) strayTests.push(p);
		}
	}
	walk(root, "");
	if (badSources.length > 0 || strayTests.length > 0) {
		console.error("structure violations:");
		for (const b of badSources) console.error(`  ✘ source at root: ${b}`);
		for (const s of strayTests) console.error(`  ✘ test outside tests/: ${s}`);
		failed = true;
	} else {
		console.log("structure conforms: sources in src/, tests in tests/, root clean");
	}
}

process.exit(failed ? 1 : 0);
