/**
 * The user's acceptance list must be visible without asking the model.
 * These tests pin what the widget and `/loop` show, as pure text.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as store from "../src/state/store.ts";
import { composeLoopStatusText, composeStatusText, composeWidgetLines } from "../src/widget.ts";
import { EMPTY_STATE, type LoopState } from "../src/state/types.ts";

const fakeTheme = {
	fg: (_color: string, text: string) => text,
	strikethrough: (text: string) => text,
};

function freshState(): LoopState {
	return { ...EMPTY_STATE, todos: [], evidence: [] };
}

/** A state with both ledgers open — the two-column layout needs both. */
function stateWithBoth(): LoopState {
	const state = freshState();
	store.createGoal(state, "开发", "r");
	state.goal!.status = "active";
	store.addTodos(state, [{ text: "干活" }]);
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["没目标时改文件 → 看到拒绝提示"]);
	return state;
}

function stateWithAcceptance(): LoopState {
	const state = freshState();
	store.createGoal(state, "开发", "r");
	state.goal!.status = "completed";
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["没目标时改文件 → 看到拒绝提示"]);
	return state;
}

test("widget shows the acceptance goal and the open items", () => {
	const state = stateWithAcceptance();
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(
		lines.some((l) => l.includes("验收") && l.includes("0/1")),
		`acceptance header with progress, got: ${JSON.stringify(lines)}`,
	);
	assert.ok(
		lines.some((l) => l.includes("没目标时改文件")),
		"the item text is visible",
	);
});

test("widget stops listing an item once it has a verdict — the empty inbox closes itself", () => {
	const state = stateWithAcceptance();
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "pass");
	assert.equal(state.acceptance?.status, "completed", "the last verdict closes the goal");
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(!lines.some((l) => l.includes("☐ #")), `no open-item line left, got: ${JSON.stringify(lines)}`);
});

test("status bar carries both counters", () => {
	const state = stateWithAcceptance();
	const text = composeStatusText(state);
	assert.ok(text?.includes("🧪 0/1"), `acceptance counter present, got: ${text}`);
});

test("widget shows failed items with their reason", () => {
	const state = stateWithAcceptance();
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "没看到提示");
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(
		lines.some((l) => l.includes("打回 1")),
		`failed counter present, got: ${JSON.stringify(lines)}`,
	);
	assert.ok(
		lines.some((l) => l.includes("❌") && l.includes("没看到提示")),
		`failed item and reason stay on screen, got: ${JSON.stringify(lines)}`,
	);
});

test("widget keeps a failed item from a closed acceptance goal visible", () => {
	const state = stateWithAcceptance();
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "旧问题");
	// simulate history: the old goal is closed and a new one opens
	state.acceptance!.status = "completed";
	store.createGoal(state, "新验收", "r", "acceptance");
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(
		lines.some((l) => l.includes("旧问题")),
		`legacy failed item stays visible, got: ${JSON.stringify(lines)}`,
	);
});

test("/loop status spells out the acceptance goal and every item", () => {
	const state = stateWithAcceptance();
	const text = composeLoopStatusText(state);
	assert.match(text, /验收目标 #\d+/);
	assert.match(text, /没目标时改文件/);
});

test("widget has no F5 hint — the shortcut speaks for itself", () => {
	const state = freshState();
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(!lines.some((l) => l.includes("F5")), `no F5 hint, got: ${JSON.stringify(lines)}`);
});

test("widget shows only the step list — no report lines", () => {
	const state = freshState();
	store.createGoal(state, "开发", "r");
	state.goal!.status = "active";
	store.addTodos(state, [{ text: "干活" }]);
	store.startTodo(state, 1);
	store.registerAction(state);
	store.completeTodo(state, 1);
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(!lines.some((l) => l.includes("📝")), `no report line in the widget, got: ${JSON.stringify(lines)}`);
});

test("wide terminal renders two columns", () => {
	const state = stateWithBoth();
	const lines = composeWidgetLines(state, fakeTheme, false, 160);
	assert.ok(
		lines.some((l) => l.includes("🎯") && l.includes("🧪")),
		`goal and acceptance on one row, got: ${JSON.stringify(lines)}`,
	);
});

test("narrow terminal falls back to one column", () => {
	const state = stateWithBoth();
	const lines = composeWidgetLines(state, fakeTheme, false, 60);
	assert.ok(!lines.some((l) => l.includes("🎯") && l.includes("🧪")), "no two-column row");
});

test("every line fits the width — Chinese doesn't overflow", () => {
	const state = stateWithBoth();
	for (const width of [60, 120, 160]) {
		for (const line of composeWidgetLines(state, fakeTheme, false, width)) {
			assert.ok(visibleWidth(line) <= width, `line wider than ${width}: ${visibleWidth(line)} "${line}"`);
		}
	}
});

test("explore mode shows its topic even with no goal", () => {
	const state = freshState();
	state.exploring = { topic: "暗色模式怎么做干净", startedAt: "" };
	const lines = composeWidgetLines(state, fakeTheme, false);
	assert.ok(
		lines.some((l) => l.includes("🔍") && l.includes("暗色模式怎么做干净")),
		`explore line present, got: ${JSON.stringify(lines)}`,
	);
});
