/**
 * The interactive checklist: what it lists, how a frame looks, and what a
 * submitted selection changes. Pure functions, no terminal needed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as store from "../src/state/store.ts";
import { applyJudgeSelection, composeJudgeLines, judgeItems } from "../src/judge.ts";
import { EMPTY_STATE, type LoopState } from "../src/state/types.ts";

const fakeTheme = {
	fg: (_color: string, text: string) => text,
};

function freshState(): LoopState {
	return { ...EMPTY_STATE, todos: [], evidence: [] };
}

function stateWithItems(): LoopState {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["没目标时改文件 → 看到拒绝", "点 commit → 看到预览"]);
	return state;
}

test("judgeItems lists only open acceptance items", () => {
	const state = stateWithItems();
	assert.equal(judgeItems(state).length, 2);
	store.applyUserVerdict(state, state.todos[0].id, "pass");
	assert.deepEqual(
		judgeItems(state).map((i) => i.id),
		[state.todos[1].id],
		"passed items drop out",
	);
});

test("checklist lines show cursor, checked and unchecked boxes", () => {
	const state = stateWithItems();
	const items = judgeItems(state);
	const lines = composeJudgeLines(items, 1, new Set([items[0].id]), fakeTheme, 120);
	const text = lines.join("\n");
	assert.ok(text.includes("[x]"), "checked box");
	assert.ok(text.includes("[ ]"), "unchecked box");
	assert.ok(text.includes("> [ ]"), "cursor on the second row");
	assert.ok(text.includes("空格勾选通过"), "legend present");
});

test("applying a selection passes only the checked items", () => {
	const state = stateWithItems();
	const [a, b] = judgeItems(state);
	const result = applyJudgeSelection(state, [a.id]);
	assert.deepEqual(result.done, [a.id]);
	assert.equal(state.todos.find((t) => t.id === a.id)?.status, "completed");
	assert.equal(state.todos.find((t) => t.id === b.id)?.status, "pending", "unchecked stays pending");
});

test("an empty selection changes nothing", () => {
	const state = stateWithItems();
	const result = applyJudgeSelection(state, []);
	assert.deepEqual(result.done, []);
	assert.ok(state.todos.every((t) => t.status === "pending"));
});

test("a fail selection records the reason on each checked item", () => {
	const state = stateWithItems();
	const [a, b] = judgeItems(state);
	const result = applyJudgeSelection(state, [a.id], "fail", "没看到");
	assert.deepEqual(result.done, [a.id]);
	assert.equal(state.todos.find((t) => t.id === a.id)?.status, "voided");
	assert.equal(state.todos.find((t) => t.id === a.id)?.voidReason, "没看到");
	assert.equal(state.todos.find((t) => t.id === b.id)?.status, "pending", "unchecked stays pending");
});

test("fail checklist legend says 打回", () => {
	const state = stateWithItems();
	const lines = composeJudgeLines(judgeItems(state), 0, new Set(), fakeTheme, 120, "fail");
	assert.ok(lines.join("\n").includes("空格勾选打回"));
});

test("pass checklist includes failed items with their reason", () => {
	const state = stateWithItems();
	const [a] = judgeItems(state);
	store.applyUserVerdict(state, a.id, "fail", "没看到");
	const items = judgeItems(state, "pass");
	assert.ok(
		items.some((i) => i.id === a.id && i.failed && i.reason === "没看到"),
		"failed item is offered for a re-judge",
	);
});

test("fail checklist skips items already failed", () => {
	const state = stateWithItems();
	const [a, b] = judgeItems(state);
	store.applyUserVerdict(state, a.id, "fail", "没看到");
	assert.deepEqual(
		judgeItems(state, "fail").map((i) => i.id),
		[b.id],
		"fail mode only offers items that still wait for a verdict",
	);
});

test("failed item renders with ❌ and reason", () => {
	const state = stateWithItems();
	const [a] = judgeItems(state);
	store.applyUserVerdict(state, a.id, "fail", "没看到");
	const text = composeJudgeLines(judgeItems(state, "pass"), 0, new Set(), fakeTheme, 120, "pass").join("\n");
	assert.ok(text.includes("❌"), "failed marker");
	assert.ok(text.includes("没看到"), "reason shown");
});

test("checking a failed item passes it", () => {
	const state = stateWithItems();
	const [a] = judgeItems(state);
	store.applyUserVerdict(state, a.id, "fail", "判错了");
	const result = applyJudgeSelection(state, [a.id], "pass");
	assert.deepEqual(result.done, [a.id]);
	assert.equal(state.todos.find((t) => t.id === a.id)?.status, "completed");
	assert.equal(state.todos.find((t) => t.id === a.id)?.voidReason, undefined);
});
