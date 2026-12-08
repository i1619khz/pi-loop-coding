import assert from "node:assert/strict";
import { test } from "node:test";
import { renderAcceptanceBlock, renderGoalBlock } from "../src/persist/projection.ts";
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

test("the acceptance inbox renders every item with its verdict and reason", () => {
	const state = freshState();
	const acc = fakeGoal({ id: 9, kind: "acceptance", title: "验收界面", status: "completed", closedAt: "2026-12-03T19:00:00Z" });
	state.todos.push(
		{ id: 20, goalId: 9, origin: "acceptance", text: "按 F5 → 接着往下说", status: "completed", rework: false, createdAt: "" },
		{
			id: 21,
			goalId: 9,
			origin: "acceptance",
			text: "敲 /loop-gap → 显示当前值",
			status: "voided",
			rework: false,
			voidReason: "提示文字错了",
			createdAt: "",
		},
		{ id: 22, goalId: 9, origin: "acceptance", text: "需求消失的项", status: "cancelled", rework: false, createdAt: "" },
	);
	const block = renderAcceptanceBlock(state, acc);
	assert.match(block, /^## 验收:验收界面/m);
	assert.match(block, /\[x\] #20 按 F5 → 接着往下说/);
	assert.match(block, /\[~\] #21 敲 \/loop-gap → 显示当前值 —— 打回:提示文字错了/);
	assert.match(block, /\[-\] #22 需求消失的项/);
	assert.match(block, /19:00 已关闭 —— 通过 1,打回 1,取消 1/);
});
