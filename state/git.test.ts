import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBranch, gitStatus, goalBranchName, mergeBase, type GitExec } from "./git.ts";

/** Real git via execFile — tests exercise the actual binary, not a mock. */
const realExec: GitExec = async (cmd, args, cwd) => {
	try {
		const stdout = execFileSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
		return { code: 0, stdout, stderr: "" };
	} catch (e) {
		const err = e as { status?: number; stdout?: string; stderr?: string };
		return { code: err.status ?? 1, stdout: err.stdout?.toString() ?? "", stderr: err.stderr?.toString() ?? "" };
	}
};

function makeRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "loop-git-test-"));
	execFileSync("git", ["init", "-b", "main"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
	writeFileSync(join(dir, "a.txt"), "hello");
	execFileSync("git", ["add", "."], { cwd: dir });
	execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
	return dir;
}

test("branch mode creates a branch and records base", async () => {
	const dir = makeRepo();
	try {
		const before = await gitStatus(realExec, dir);
		assert.equal(before.branch, "main");
		assert.equal(before.dirty, false);
		assert.ok(before.head);
		const err = await createBranch(realExec, dir, "loop/4-test-goal");
		assert.equal(err, null);
		const after = await gitStatus(realExec, dir);
		assert.equal(after.branch, "loop/4-test-goal");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gitStatus detects dirty worktree — verify refuses dirty state", async () => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, "a.txt"), "changed");
		const st = await gitStatus(realExec, dir);
		assert.equal(st.dirty, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("createBranch refuses to overwrite an existing branch", async () => {
	const dir = makeRepo();
	try {
		await createBranch(realExec, dir, "loop/4-x");
		const err = await createBranch(realExec, dir, "loop/4-x");
		assert.match(err ?? "", /已经存在/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("goalBranchName is git-safe and length-capped", () => {
	const name = goalBranchName(4, "合并 rpiv-todo 机器层进 loop");
	assert.match(name, /^loop\/4-/);
	assert.ok(!name.includes(" "));
	assert.ok(name.length < 60);
});

test("mergeBase finds divergence point", async () => {
	const dir = makeRepo();
	try {
		await createBranch(realExec, dir, "loop/4-x");
		writeFileSync(join(dir, "b.txt"), "new");
		execFileSync("git", ["add", "."], { cwd: dir });
		execFileSync("git", ["commit", "-m", "work"], { cwd: dir });
		const mb = await mergeBase(realExec, dir, "main");
		const headMain = execFileSync("git", ["rev-parse", "main"], { cwd: dir, encoding: "utf-8" }).trim();
		assert.equal(mb, headMain);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
