import assert from "node:assert/strict";
import { test } from "node:test";
import * as store from "./store.ts";
import { decideNoGoalNudge, judgeHumanConfirm, judgeNonceAnswer, logNonceFailure } from "./store.ts";
import { EMPTY_STATE, type LoopState } from "./types.ts";

function freshState(): LoopState {
	return { ...EMPTY_STATE, todos: [], evidence: [] };
}

test("no nudge when there is a goal", () => {
	const d = decideNoGoalNudge({ hasGoal: true, mutationSeq: 5, nudgeCount: 0 });
	assert.equal(d.fire, false);
});

test("no nudge when nothing was mutated", () => {
	const d = decideNoGoalNudge({ hasGoal: false, mutationSeq: 0, nudgeCount: 0 });
	assert.equal(d.fire, false);
});

test("first nudge fires with the calm wording", () => {
	const d = decideNoGoalNudge({ hasGoal: false, mutationSeq: 3, nudgeCount: 0 });
	assert.equal(d.fire, true);
	assert.equal(d.count, 1);
	assert.match(d.text, /没有立过 goal/);
	assert.doesNotMatch(d.text, /第 \d+ 次/);
});

test("second nudge must not repeat verbatim — it carries the count", () => {
	const first = decideNoGoalNudge({ hasGoal: false, mutationSeq: 3, nudgeCount: 0 });
	const second = decideNoGoalNudge({ hasGoal: false, mutationSeq: 6, nudgeCount: first.count });
	assert.equal(second.fire, true);
	assert.notEqual(second.text, first.text);
	assert.match(second.text, /第 2 次/);
	assert.match(second.text, /提醒过 1 次/);
});

test("escalation keeps incrementing and offers the explicit quick-fix out", () => {
	let count = 0;
	for (const expected of [1, 2, 3]) {
		const d = decideNoGoalNudge({ hasGoal: false, mutationSeq: 10, nudgeCount: count });
		count = d.count;
		assert.equal(count, expected);
	}
	const third = decideNoGoalNudge({ hasGoal: false, mutationSeq: 10, nudgeCount: 2 });
	assert.match(third.text, /随手快改/);
});

test("goal creation silences the nudge", () => {
	const d = decideNoGoalNudge({ hasGoal: true, mutationSeq: 99, nudgeCount: 2 });
	assert.equal(d.fire, false);
});

test("fast confirm rejected — under 2s cannot be a human", () => {
	const fast = judgeHumanConfirm(150, true);
	assert.equal(fast.confirmed, false);
	assert.equal(fast.hollow, true);
});

test("slow confirm accepted — 2s+ is plausibly human", () => {
	const slow = judgeHumanConfirm(2600, true);
	assert.equal(slow.confirmed, true);
	assert.equal(slow.hollow, false);
});

test("a 'no' answer is never hollow regardless of speed", () => {
	const no = judgeHumanConfirm(50, false);
	assert.equal(no.confirmed, false);
	assert.equal(no.hollow, false);
});

test("unconfirmed human in blockers — close failure must name what's missing", () => {
	const state = freshState();
	store.createGoal(state, "t", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "m1" },
		{ n: 2, kind: "machine", text: "m2" },
		{ n: 3, kind: "human", text: "human only" },
	], ["node", "x"]);
	state.evidence.push({ id: 1, goalId: 1, mutationSeq: 0, at: "", command: ["node", "x"], exitCode: 0, outputTail: "ok", truncated: false, killed: false });
	const report = store.reconcileGoal(state, { humanConfirmed: [] });
	assert.equal(report.canClose, false);
	assert.ok(report.blockers.some((b) => b.includes("人审")), `blockers must mention human confirmation, got: ${JSON.stringify(report.blockers)}`);
});

test("hollow confirm logged — the hollow event becomes public record", () => {
	const state = freshState();
	store.createGoal(state, "t", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "m1" },
		{ n: 2, kind: "machine", text: "m2" },
		{ n: 3, kind: "human", text: "human only" },
	], ["node", "x"]);
	store.logHollowConfirm(state, 3, 150);
	const log = state.goal?.amendments.find((a) => a.what.includes("150ms"));
	assert.ok(log, "hollow confirmation must appear in amendments");
	assert.match(log.what, /无效确认/);
});

test("nonce challenge: correct answer confirms", () => {
	const r = judgeNonceAnswer("4821", "4821");
	assert.equal(r.confirmed, true);
});

test("nonce challenge: empty or cancelled input is indeterminate, not an offense", () => {
	assert.equal(judgeNonceAnswer(undefined, "4821").noAnswer, true);
	assert.equal(judgeNonceAnswer("  ", "4821").noAnswer, true);
});

test("nonce challenge: wrong answer is loggable evidence of automation", () => {
	const r = judgeNonceAnswer("0000", "4821");
	assert.equal(r.confirmed, false);
	assert.equal(r.wrongAnswer, true);
});

test("nonce failure becomes public record in amendments", () => {
	const state = freshState();
	store.createGoal(state, "t", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "m1" },
		{ n: 2, kind: "machine", text: "m2" },
		{ n: 3, kind: "human", text: "human only" },
	], ["node", "x"]);
	logNonceFailure(state, 3, "0000");
	assert.ok(state.goal?.amendments.some((a) => a.what.includes("nonce 挑战收到错误答案")));
});
