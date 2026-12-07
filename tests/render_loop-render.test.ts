import assert from "node:assert/strict";
import { test } from "node:test";
import { describeCommitCall, describeLoopCall, loopActionLabel, loopToolRendererResolver, truncate } from "../src/render/loop-render.ts";

test("action labels human — every loop action maps to plain Chinese", () => {
	assert.equal(loopActionLabel("close_goal"), "关闭目标");
	assert.equal(loopActionLabel("verify"), "跑验证");
	assert.equal(loopActionLabel("create_goal"), "立目标");
	assert.equal(loopActionLabel("reconcile"), "核对验收");
	// unknown actions fall back to the raw name — never crash, never blank
	assert.equal(loopActionLabel("future_action"), "future_action");
});

test("args in label — key argument rides along, nothing else", () => {
	assert.ok(describeLoopCall({ action: "start_todo", id: 7 }).includes("#7"));
	assert.ok(describeLoopCall({ action: "create_goal", title: "修复登录" }).includes("修复登录"));
	assert.equal(describeLoopCall({ action: "get_status" }), "查看进度");
	// long titles truncate instead of wrecking the line
	const long = describeLoopCall({ action: "create_goal", title: "x".repeat(100) });
	assert.ok(long.length < 60, `truncated, got len ${long.length}`);
});

test("commit shows the assembled head — type, scope and subject", () => {
	assert.equal(describeCommitCall({ type: "fix", scope: "gates", subject: "修崩溃" }), "提交:fix(gates): 修崩溃");
	// fields stream in one at a time — partial args must not crash or show noise
	assert.equal(describeCommitCall({ type: "fix" }), "提交:");
	const long = describeCommitCall({ type: "feat", scope: "loop", subject: "y".repeat(100) });
	assert.ok(long.length < 70);
});

test("renderers via chain — resolver claims only loop/commit, passes others through", () => {
	const base = { renderCall: "downstream" };
	assert.equal(
		loopToolRendererResolver("read", () => base as never),
		base,
		"other tools untouched",
	);
	const loopOut = loopToolRendererResolver("loop", () => base as never)!;
	assert.ok(loopOut.renderCall, "loop gets a renderCall");
	assert.ok(!("renderResult" in loopOut), "no renderResult override — results render as-is");
	const commitOut = loopToolRendererResolver("commit", () => undefined)!;
	assert.ok(commitOut.renderCall, "commit renders even with empty chain");
});

test("truncate helper boundaries", () => {
	assert.equal(truncate("abc", 3), "abc");
	assert.equal(truncate("abcd", 3), "ab…");
});
