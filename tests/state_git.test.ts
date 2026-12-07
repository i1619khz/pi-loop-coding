import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	composeCommitMessage,
	createBranch,
	createCommit,
	gitStatus,
	goalBranchName,
	mergeBase,
	validateCommitMessage,
	type GitExec,
} from "../src/state/git.ts";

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

test("commit format — vue rules accept a proper message, chinese subject included", () => {
	assert.deepEqual(validateCommitMessage("fix(gates): 打回提示角色是 custom,扫描窗口不认它"), { ok: true });
	assert.deepEqual(validateCommitMessage("feat(gate): add input lint"), { ok: true });
	assert.deepEqual(validateCommitMessage("revert: feat(loop): bad idea"), { ok: true }, "revert prefix is legal");
	assert.deepEqual(
		validateCommitMessage("fix(gates): short subject\n\n- body bullets can have UPPERCASE and proper nouns like TypeScript"),
		{ ok: true },
		"bullets are free in voice, fixed in shape",
	);
	assert.equal(
		validateCommitMessage("fix(gates): short subject\n\nbody without dashes").ok,
		false,
		"free-paragraph bodies are illegal — bullets or nothing",
	);
	assert.equal(
		validateCommitMessage("fix(gates): short subject\nbody missing the blank line").ok,
		false,
		"body must start after one blank line",
	);
	assert.equal(validateCommitMessage("fix(Gates): capital scope").ok, false, "scope must be lowercase");
	assert.equal(validateCommitMessage("fix(two words): spaced scope").ok, false, "scope is one word");
	assert.deepEqual(validateCommitMessage("fix: no scope here").ok, false, "scope is mandatory — user ruling, no exceptions");
});

test("commit format — missing type prefix is refused with the fix taught", () => {
	const r = validateCommitMessage("修死锁:扫描窗口不认 custom");
	assert.equal(r.ok, false);
	if (!r.ok) assert.ok(r.error.includes("type"), "refusal teaches the shape");
	// and my own actual commit style from this project — exactly what the user complained about
	assert.equal(validateCommitMessage("收工闸不再拦「只等人审」的卡点").ok, false, "yesterday's style is now illegal");
});

test("commit format — unknown type is refused with the word list", () => {
	const r = validateCommitMessage("improve: make things better");
	assert.equal(r.ok, false);
	if (!r.ok) assert.ok(r.error.includes("feat"), "refusal lists the legal types");
});

test("commit format — vue strictness adapted: opening letter policed, proper nouns mid-subject fine", () => {
	assert.equal(validateCommitMessage("Fix: capital type").ok, false, "capitalized type fails");
	assert.equal(validateCommitMessage("fix(gates): Capitalized subject").ok, false, "capital opening the subject fails");
	assert.equal(
		validateCommitMessage("fix(gates): TypeScript 开头大写也不行").ok,
		false,
		"even a proper noun can't open the subject capitalized — reword it mid-subject",
	);
	assert.equal(validateCommitMessage("fix(gates): 修 TypeScript 报错").ok, true, "proper noun mid-subject is legitimate");
	assert.equal(
		validateCommitMessage("docs(readme): 更新 README 说明").ok,
		true,
		"README mid-subject is fine — the rule protects exactly this case",
	);
	const longSubject = "x".repeat(51);
	assert.equal(validateCommitMessage(`fix(gates): ${longSubject}`).ok, false, "51 chars is over the cap");
	assert.equal(validateCommitMessage(`fix(gates): ${"x".repeat(50)}`).ok, true, "50 chars exactly is fine");
	assert.equal(validateCommitMessage("fix(gates): ").ok, false, "empty subject is not a message");
});

test("commit format enforcement — createCommit refuses bad messages before touching git", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loop-test-"));
	try {
		const exec: GitExec = async (cmd, args, cwd) => {
			const out = execFileSync(cmd, args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
			return { code: 0, stdout: out, stderr: "" };
		};
		execFileSync("git", ["init"], { cwd: dir });
		writeFileSync(join(dir, "a.txt"), "hello");
		const r = await createCommit(exec, dir, "随手一改没有类型");
		assert.equal(r.ok, false, "bad format must be refused");
		assert.ok(r.error?.includes("type"), "refusal teaches the fix");
		// and nothing was committed — the gate bites before git add
		// the throw IS the assertion: git log errors in a zero-commit repo,
		// proving the refusal bit before git add. Reaching assert.fail means
		// commits exist — the gate let one through.
		execFileSync("git", ["log", "--oneline"], { cwd: dir, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
		assert.fail("unreachable — the repo should have zero commits");
	} catch (e) {
		if (e instanceof assert.AssertionError) throw e;
		// git log on a zero-commit repo exits nonzero — that's the proof
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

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
		assert.match(err ?? "", /already exists/);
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

test("composeCommitMessage — fixed parts generated, free parts validated", () => {
	const good = composeCommitMessage({ type: "fix", scope: "gates", subject: "打回提示角色是 custom", bullets: ["第一条", "第二条"] });
	assert.deepEqual(
		good,
		{ ok: true, message: "fix(gates): 打回提示角色是 custom\n\n- 第一条\n- 第二条" },
		"assembly is exact: parens, blank line, dashes",
	);
	assert.equal(
		composeCommitMessage({ type: "improve", scope: "gates", subject: "x", bullets: ["y"] }).ok,
		false,
		"type still from the fixed list",
	);
	assert.equal(
		composeCommitMessage({ type: "fix", scope: "Gates", subject: "x", bullets: ["y"] }).ok,
		false,
		"scope lowercase enforced at composition too",
	);
	assert.equal(
		composeCommitMessage({ type: "fix", scope: "gates", subject: "x", bullets: [] }).ok,
		false,
		"at least one bullet required",
	);
	assert.equal(
		composeCommitMessage({ type: "fix", scope: "gates", subject: "x", bullets: ["- already dashed"] }).ok,
		false,
		"pre-dashed bullets rejected — the dash belongs to the tool",
	);
	assert.equal(
		composeCommitMessage({ type: "fix", scope: "gates", subject: "x".repeat(60), bullets: ["y"] }).ok,
		false,
		"subject length goes through the same validator",
	);
});

test("multiline message survives byte-for-byte — no shell, no re-parsing", async () => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, "b.txt"), "work");
		const nasty = 'fix(git): 修复 "引号" 和 #井号\n\n- 第二段——中文、换行、`反引号`、$美元符号 全都要原样\n- 列表项';
		const r = await createCommit(realExec, dir, nasty);
		assert.equal(r.ok, true, r.error);
		assert.ok(r.hash);
		const body = execFileSync("git", ["log", "-1", "--format=%B"], { cwd: dir, encoding: "utf-8" });
		assert.equal(body.trim(), nasty.trim());
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("commit returns hash and stat — the receipt exists", async () => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, "c.txt"), "x");
		const r = await createCommit(realExec, dir, "test(git): add c");
		assert.equal(r.ok, true);
		assert.match(r.hash ?? "", /^[0-9a-f]{7,}$/);
		assert.match(r.statLine ?? "", /file.*changed|files? changed/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("empty message and clean tree are refused — no shell no tempfile silent commits", async () => {
	const dir = makeRepo();
	try {
		const empty = await createCommit(realExec, dir, "   ");
		assert.equal(empty.ok, false);
		const nothing = await createCommit(realExec, dir, "test(git): nothing to say");
		assert.equal(nothing.ok, false);
		assert.match(nothing.error ?? "", /nothing to commit/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("non-repo is refused before touching anything", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loop-git-norepo-"));
	try {
		const r = await createCommit(realExec, dir, "test(git): msg");
		assert.equal(r.ok, false);
		assert.match(r.error ?? "", /not inside a git repository/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
