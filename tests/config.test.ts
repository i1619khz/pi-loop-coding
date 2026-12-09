/**
 * Project config: .pi/loop.json names the project's own formatter and
 * linter, and the commit tool runs them before a commit lands.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readLoopConfig } from "../src/config.ts";

function projectWith(config?: string): string {
	const dir = mkdtempSync(join(tmpdir(), "loop-config-"));
	if (config !== undefined) {
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ".pi", "loop.json"), config, "utf-8");
	}
	return dir;
}

test("no config file means no hooks", () => {
	assert.deepEqual(readLoopConfig(projectWith()), { beforeCommit: [] });
});

test("beforeCommit commands are read in order", () => {
	const dir = projectWith(JSON.stringify({ beforeCommit: ["npx oxfmt .", "npx oxlint"] }));
	assert.deepEqual(readLoopConfig(dir).beforeCommit, ["npx oxfmt .", "npx oxlint"]);
});

test("a broken config falls back to the defaults instead of breaking commits", () => {
	assert.deepEqual(readLoopConfig(projectWith("{ not json")), { beforeCommit: [] });
});

test("non-string entries are dropped, not passed to a shell", () => {
	const dir = projectWith(JSON.stringify({ beforeCommit: ["npx oxlint", 42, null, "  "] }));
	assert.deepEqual(readLoopConfig(dir).beforeCommit, ["npx oxlint"]);
});
