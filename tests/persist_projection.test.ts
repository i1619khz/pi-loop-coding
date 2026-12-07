import assert from "node:assert/strict";
import { test } from "node:test";
import { renderGoalBlock } from "../src/persist/projection.ts";
import { EMPTY_STATE, type Goal, type LoopState } from "../src/state/types.ts";

function freshState(): LoopState {
	return { ...EMPTY_STATE, todos: [], evidence: [] };
}

function fakeGoal(overrides: Partial<Goal> = {}): Goal {
	return {
		id: 1,
		kind: "development",
		title: "修复收工提示习惯化",
		requirement: "同一文本重复出现会变成噪音,需要不重复、再触发必升级。",
		criteria: [
			{ n: 1, kind: "machine", text: "同一文本绝不原样重复" },
			{ n: 2, kind: "machine", text: "单测覆盖" },
			{ n: 3, kind: "human", text: "文案说人话" },
		],
		criteriaFrozen: true,
		amendments: [{ at: 5, ts: "2026-12-03T16:57:00Z", what: "proof 锚点修正", why: "锚点写错了" }],
		verifyCommand: ["node", "scripts/verify.mjs"],
		status: "active",
		createdAt: "2026-12-03T16:55:00Z",
		activatedAt: "2026-12-03T16:55:30Z",
		...overrides,
	};
}

function withTodos(state: LoopState): LoopState {
	state.todos.push(
		{ id: 1, goalId: 1, text: "抽纯函数", status: "completed", rework: false, createdAt: "", completedAt: "2026-12-03T16:56:00Z" },
		{ id: 2, goalId: 1, text: "写测试", status: "in_progress", rework: false, createdAt: "" },
		{ id: 3, goalId: 1, text: "review 后关闭", status: "voided", rework: false, voidReason: "review 并入人审", createdAt: "" },
	);
	return state;
}

test("renders clean work-log surface — title is plain, no machine noise", () => {
	const block = renderGoalBlock(withTodos(freshState()), fakeGoal());
	const surface = block.split("<details>")[0];
	assert.match(surface, /^## 修复收工提示习惯化\n/m);
	assert.ok(!surface.includes("[machine]"), "surface must not carry criterion labels");
	assert.ok(!surface.includes("验证命令"), "surface must not carry verify command");
	assert.ok(!surface.includes("修订"), "surface must not carry amendments");
	assert.ok(!surface.includes("**状态**"), "no machine metadata on surface");
	// requirement is a paragraph of plain speech right under the title
	const afterTitle = surface.split("\n").slice(1, 4).join("\n");
	assert.match(afterTitle, /同一文本重复出现会变成噪音/);
});

test("mechanism details folded — criteria/verify/amendments inside details", () => {
	const block = renderGoalBlock(withTodos(freshState()), fakeGoal());
	const folded = block.split("<details>")[1] ?? "";
	assert.ok(block.includes("<details>"), "has fold");
	assert.match(folded, /\[machine\]:同一文本绝不原样重复/);
	assert.match(folded, /验证命令/);
	assert.match(folded, /proof 锚点修正/);
});

test("void reason stays visible on the surface — explicitness is the ledger's soul", () => {
	const block = renderGoalBlock(withTodos(freshState()), fakeGoal());
	const surface = block.split("<details>")[0];
	assert.match(surface, /作废:review 并入人审/);
	assert.match(surface, /- \[x\] 抽纯函数 \(16:56\)/);
	assert.match(surface, /- \[>\] 写测试/);
});

test("terminal line appears on completed goals, plain and dated", () => {
	const goal = fakeGoal({ status: "completed", closedAt: "2026-12-03T17:10:00Z" });
	const block = renderGoalBlock(withTodos(freshState()), goal);
	const surface = block.split("<details>")[0];
	assert.match(surface, /> 17:10 完成,验收全部通过/);
	const abandoned = renderGoalBlock(
		withTodos(freshState()),
		fakeGoal({ status: "abandoned", closedAt: "2026-12-03T18:00:00Z", abandonReason: "方向变了" }),
	);
	assert.match(abandoned.split("<details>")[0], /> 18:00 放弃 —— 方向变了/);
});
