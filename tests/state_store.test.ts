import assert from "node:assert/strict";
import { test } from "node:test";
import * as store from "../src/state/store.ts";
import { decideNoGoalNudge, judgeHumanConfirm, judgeNonceAnswer, logNonceFailure, splitBlockersByOwner } from "../src/state/store.ts";
import { EMPTY_STATE, type LoopState } from "../src/state/types.ts";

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
	assert.match(d.text, /without any goal/);
	assert.doesNotMatch(d.text, /#\d/);
});

test("second nudge must not repeat verbatim — it carries the count", () => {
	const first = decideNoGoalNudge({ hasGoal: false, mutationSeq: 3, nudgeCount: 0 });
	const second = decideNoGoalNudge({ hasGoal: false, mutationSeq: 6, nudgeCount: first.count });
	assert.equal(second.fire, true);
	assert.notEqual(second.text, first.text);
	assert.match(second.text, /#2/);
	assert.match(second.text, /reminded 1 time/);
});

test("escalation keeps incrementing and offers the explicit quick-fix out", () => {
	let count = 0;
	for (const expected of [1, 2, 3]) {
		const d = decideNoGoalNudge({ hasGoal: false, mutationSeq: 10, nudgeCount: count });
		count = d.count;
		assert.equal(count, expected);
	}
	const third = decideNoGoalNudge({ hasGoal: false, mutationSeq: 10, nudgeCount: 2 });
	assert.match(third.text, /quick edit/);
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
	assert.ok(report.blockers.some((b) => b.includes("human confirmation")), `blockers must mention human confirmation, got: ${JSON.stringify(report.blockers)}`);
});

test("blocker ownership — human-confirmation blockers are the user's clock, not mine", () => {
	const { mine, users } = splitBlockersByOwner([
		"no fresh all-green verify record (no edits allowed after verify)",
		"criterion 5 awaits human confirmation — only the user can judge this one",
	]);
	assert.equal(mine.length, 1, "verify is my work");
	assert.equal(users.length, 1, "human confirmation is the user's clock");
	assert.ok(users[0].includes("criterion 5"));
});

test("blocker ownership — pure human-pending means the gate stays silent", () => {
	// the live-fire case: goal fully verified, only the human vote missing —
	// nothing the assistant can do, so nothing to nag about
	const { mine, users } = splitBlockersByOwner([
		"criterion 5 awaits human confirmation — only the user can judge this one",
	]);
	assert.equal(mine.length, 0, "nothing actionable — no nudge, no pressure");
	assert.equal(users.length, 1);
});

test("proof capture — hit verdicts are judged against the full output, not the tail window", () => {
	// the live failure at 78 tests: the proof-bearing test names scrolled
	// out of the 4000-char tail while genuinely passing — post-hoc scanning
	// convicted an innocent green run
	const state = structuredClone(EMPTY_STATE);
	store.createGoal(state, "g", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "a", proof: "jargon detector" },
		{ n: 2, kind: "machine", text: "b", proof: "speech gate" },
		{ n: 3, kind: "machine", text: "c" },
	], ["node", "x"]);
	// full output has the proofs at the top; the tail is filler that pushed them out
	const filler = "x".repeat(5000);
	const full = `✔ jargon detector passes\n✔ speech gate passes\n${filler}`;
	const tailOnly = full.slice(-4000);
	assert.ok(!tailOnly.includes("jargon detector"), "setup: proofs must be outside the tail, reproducing the live case");
	store.recordEvidence(state, { command: ["node", "x"], exitCode: 0, outputTail: tailOnly, truncated: false, killed: false }, full);
	const report = store.reconcileGoal(state, { humanConfirmed: [] });
	const c1 = report.criteriaResults.find((r) => r.n === 1);
	const c2 = report.criteriaResults.find((r) => r.n === 2);
	assert.equal(c1?.verdict, "pass", "proof hit survives outside the tail — judged at capture time");
	assert.equal(c2?.verdict, "pass");
});

test("proof capture — a genuinely missing proof still convicts", () => {
	const state = structuredClone(EMPTY_STATE);
	store.createGoal(state, "g", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "a", proof: "never-ran-test" },
		{ n: 2, kind: "machine", text: "b" },
		{ n: 3, kind: "machine", text: "c" },
	], ["node", "x"]);
	store.recordEvidence(state, { command: ["node", "x"], exitCode: 0, outputTail: "✔ other tests", truncated: false, killed: false }, "✔ other tests");
	const report = store.reconcileGoal(state, { humanConfirmed: [] });
	const c1 = report.criteriaResults.find((r) => r.n === 1);
	assert.equal(c1?.verdict, "fail", "missing proof is still a failure — the new mechanism doesn't loosen anything");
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
	assert.match(log.what, /invalid/);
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
	assert.ok(state.goal?.amendments.some((a) => a.what.includes("nonce challenge got a wrong answer")));
});

// ---------------------------------------------------------------------------
// rpiv-todo merge: reducer machinery with our policy
// ---------------------------------------------------------------------------

import { applyTodoMutation, isTransitionValid } from "../src/state/todo-reducer.ts";
import { detectCycle } from "../src/state/task-graph.ts";
import { readFileSync } from "node:fs";

function goalState(): LoopState {
	const state = freshState();
	store.createGoal(state, "t", "r");
	store.activateGoal(state, [
		{ n: 1, kind: "machine", text: "m1" },
		{ n: 2, kind: "machine", text: "m2" },
		{ n: 3, kind: "machine", text: "m3" },
	], ["node", "x"]);
	return state;
}

test("detectCycle catches a real cycle through existing tasks", () => {
	const todos = [
		{ id: 1, goalId: 1, text: "a", status: "pending", rework: false, blockedBy: [2], createdAt: "" },
		{ id: 2, goalId: 1, text: "b", status: "pending", rework: false, createdAt: "" },
	] as never[];
	assert.equal(detectCycle(todos, 2, [1]), true);
	assert.equal(detectCycle(todos, 2, []), false);
});

test("batch create rejects forward and mutual intra-batch references", () => {
	const fwd = applyTodoMutation([], "add", {
		goalId: 1,
		items: [
			{ text: "first", blockedBy: [2] },
			{ text: "second" },
		],
	});
	assert.equal(fwd.op.kind, "error");
	const self = applyTodoMutation([], "add", {
		goalId: 1,
		items: [{ text: "only", blockedBy: [1] }],
	});
	assert.equal(self.op.kind, "error");
});

test("batch create accepts backward intra-batch dependencies — plans are chains", () => {
	const r = applyTodoMutation([], "add", {
		goalId: 1,
		items: [
			{ text: "first" },
			{ text: "second", blockedBy: [1] },
		],
	});
	assert.equal(r.op.kind, "add");
});

test("batch create accepts dependency on an EXISTING todo", () => {
	const existing = [{ id: 1, goalId: 1, text: "old", status: "pending", rework: false, createdAt: "" }] as never[];
	const r = applyTodoMutation(existing, "add", {
		goalId: 1,
		items: [{ text: "new", blockedBy: [1] }],
	});
	assert.equal(r.op.kind, "add");
});

test("blocked todo cannot start — the dependency graph bites", () => {
	const state = goalState();
	store.addTodos(state, [{ text: "prerequisite" }, { text: "dependent", blockedBy: [1] }]);
	// dependent is #2, blocked by #1 which is still pending
	const r = store.startTodo(state, 2);
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /prerequisite/);
	// after completing #1, #2 may start
	store.startTodo(state, 1);
	store.completeTodo(state, 1);
	const r2 = store.startTodo(state, 2);
	assert.equal(r2.ok, true);
});

test("completed cannot reopen — transitions are one-way", () => {
	assert.equal(isTransitionValid("completed", "in_progress"), false);
	assert.equal(isTransitionValid("completed", "pending"), false);
	assert.equal(isTransitionValid("in_progress", "pending"), false);
	assert.equal(isTransitionValid("pending", "completed"), false);
	assert.equal(isTransitionValid("pending", "in_progress"), true);
	assert.equal(isTransitionValid("in_progress", "completed"), true);
	assert.equal(isTransitionValid("voided", "pending"), false);
});

test("void requires a reason — silent disappearance is the one illegal act", () => {
	const state = goalState();
	store.addTodos(state, [{ text: "doomed" }]);
	const r = store.voidTodo(state, 1, "  ");
	assert.equal(r.ok, false);
	const r2 = store.voidTodo(state, 1, "方向变了");
	assert.equal(r2.ok, true);
});

test("provenance headers on copied files — attribution is part of the machine", () => {
	const tg = readFileSync(new URL("../src/state/task-graph.ts", import.meta.url), "utf-8");
	const tr = readFileSync(new URL("../src/state/todo-reducer.ts", import.meta.url), "utf-8");
	assert.match(tg, /Copied from @juicesharp\/rpiv-todo \(MIT\)/);
	assert.match(tg, /copied 2026-12-03/);
	assert.match(tr, /Adapted from @juicesharp\/rpiv-todo \(MIT\)/);
	assert.match(tr, /adapted 2026-12-03/);
});

test("in_progress exclusivity survives the reducer rewrite", () => {
	const state = goalState();
	store.addTodos(state, [{ text: "one" }, { text: "two" }]);
	assert.equal(store.startTodo(state, 1).ok, true);
	const r = store.startTodo(state, 2);
	assert.equal(r.ok, false);
	if (!r.ok) assert.match(r.error, /one at a time/);
});

// ---------------------------------------------------------------------------
// Settle gate: signature-scoped nudge counting
// ---------------------------------------------------------------------------

import { decideSettleNudge, initialSettleNudge } from "../src/state/store.ts";

test("same blocker signature nudges at most twice, then silence", () => {
	let s = initialSettleNudge();
	const d1 = decideSettleNudge(s, "review stale");
	assert.equal(d1.fire, true);
	assert.equal(d1.count, 1);
	const d2 = decideSettleNudge(d1.next, "review stale");
	assert.equal(d2.fire, true);
	assert.equal(d2.count, 2);
	const d3 = decideSettleNudge(d2.next, "review stale");
	assert.equal(d3.fire, false);
	const d4 = decideSettleNudge(d3.next, "review stale");
	assert.equal(d4.fire, false);
});

test("a changed blocker re-arms the nudge — new problems deserve fresh voice", () => {
	let s = initialSettleNudge();
	s = decideSettleNudge(s, "a").next;
	s = decideSettleNudge(s, "a").next;
	assert.equal(decideSettleNudge(s, "a").fire, false);
	const d = decideSettleNudge(s, "a|new blocker");
	assert.equal(d.fire, true);
	assert.equal(d.count, 1);
});

test("resolution clears the record — a recurrence is a new problem", () => {
	let s = initialSettleNudge();
	s = decideSettleNudge(s, "a").next;
	s = decideSettleNudge(s, "a").next;
	assert.equal(decideSettleNudge(s, "a").fire, false);
	s = decideSettleNudge(s, null).next; // blockers resolved once
	const d = decideSettleNudge(s, "a");
	assert.equal(d.fire, true);
	assert.equal(d.count, 1);
});

test("branch mode commit hint fires only when branch-mode active and tree dirty", async () => {
	const { branchModeCommitHint } = await import("../src/state/store.ts");
	const s = () => {
		const st = freshState();
		st.goal = {
			id: 1, title: "t", requirement: "r", criteria: [], criteriaFrozen: true, amendments: [],
			status: "active", createdAt: "", branchMode: true, branchName: "loop/1-t", baseBranch: "main",
		};
		return st;
	};
	// branch mode commit hint: dirty tree under branch mode → remind
	assert.ok(branchModeCommitHint(s(), true)?.includes("commit tool"));
	// clean tree → silence
	assert.equal(branchModeCommitHint(s(), false), null);
	// non-branch mode → silence even when dirty
	const nb = s();
	nb.goal!.branchMode = false;
	assert.equal(branchModeCommitHint(nb, true), null);
});
