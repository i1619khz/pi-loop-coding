/**
 * Acceptance goals — the user's inbox. The model writes the trial list,
 * the user gives the verdict. These tests pin the two doors shut:
 * the model can't close an acceptance step, and a development goal can't
 * close without handing a trial list over.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import * as store from "../src/state/store.ts";
import { isLoopState } from "../src/state/replay.ts";
import { EMPTY_STATE, type LoopState } from "../src/state/types.ts";

function freshState(): LoopState {
	return { ...EMPTY_STATE, todos: [], evidence: [] };
}

function activeDevelopmentGoal(state: LoopState): void {
	store.createGoal(state, "开发", "r");
	const goal = state.goal!;
	goal.status = "active";
	goal.criteriaFrozen = true;
}

test("goal kind defaults to development", () => {
	const state = freshState();
	store.createGoal(state, "t", "r");
	assert.equal(state.goal?.kind, "development");
});

test("an acceptance goal is born active without 3-7 criteria", () => {
	const state = freshState();
	const r = store.createGoal(state, "验收", "用户逐条试用", "acceptance");
	assert.ok(!("error" in r));
	assert.equal(state.acceptance?.status, "active");
	assert.equal(state.acceptance?.criteria.length, 0, "no frozen criteria needed");
	assert.equal(state.goal, undefined, "does not take the development slot");
});

test("a second acceptance goal is refused while one is open", () => {
	const state = freshState();
	store.createGoal(state, "验收1", "r", "acceptance");
	const second = store.createGoal(state, "验收2", "r", "acceptance");
	assert.ok("error" in second);
	assert.equal(state.acceptance?.title, "验收1", "the first one stays");
});

test("old snapshots without kind still load", () => {
	const old = {
		mutationSeq: 0,
		phase: "implement",
		goal: { id: 1, title: "t", requirement: "r", criteria: [], criteriaFrozen: true, amendments: [], status: "active", createdAt: "" },
		todos: [],
		evidence: [],
		nextGoalId: 2,
		nextTodoId: 1,
		nextEvidenceId: 1,
		circuitFailures: 0,
	};
	assert.equal(isLoopState(old), true);
});

test("the scoreboard starts at zero and old snapshots without it still load", () => {
	assert.deepEqual(EMPTY_STATE.stats, { reportGateFires: 0, writeGateRefusals: 0 });
	const old = {
		mutationSeq: 0,
		phase: "intake",
		todos: [],
		evidence: [],
		nextGoalId: 1,
		nextTodoId: 1,
		nextEvidenceId: 1,
		circuitFailures: 0,
	};
	assert.equal(isLoopState(old), true, "missing stats doesn't invalidate the snapshot");
});

test("acceptance steps: the model cannot close them, the user can", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["没目标时改文件 → 看到拒绝提示"]);
	const id = state.todos[0].id;

	const modelTry = store.completeTodo(state, id, "model");
	assert.equal(modelTry.ok, false, "model refused");
	assert.match(modelTry.ok ? "" : modelTry.error, /user's verdict/);

	const userPass = store.applyUserVerdict(state, id, "pass");
	assert.ok(userPass.ok, "user closes it");
	assert.equal(state.todos[0].status, "completed");
});

test("acceptance fail needs a reason and voids the step", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["点 commit 按钮 → 看到预览"]);
	const id = state.todos[0].id;

	const noReason = store.applyUserVerdict(state, id, "fail");
	assert.equal(noReason.ok, false, "no reason refused");

	const failed = store.applyUserVerdict(state, id, "fail", "预览没出现");
	assert.ok(failed.ok);
	assert.equal(state.todos[0].status, "voided");
	assert.equal(state.todos[0].voidReason, "预览没出现");
});

test("acceptance steps must read «动作 → 预期» — vague text refused", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	const vague = store.addAcceptanceItems(state, ["确认功能正常"]);
	assert.equal(vague.ok, false);
	assert.match(vague.ok ? "" : vague.error, /动作 → 预期/);
	const concrete = store.addAcceptanceItems(state, ["没目标时改文件 → 看到拒绝提示"]);
	assert.ok(concrete.ok);
});

test("a development close hands items to the acceptance goal", () => {
	const state = freshState();
	activeDevelopmentGoal(state);
	store.closeGoal(state);
	const handoff = store.handOffAcceptance(state, ["没目标时改文件 → 看到拒绝提示"]);
	assert.ok(handoff.ok);
	assert.equal(state.acceptance?.status, "active");
	assert.equal(state.todos.length, 1);
	assert.equal(state.todos[0].goalId, state.acceptance!.id);
});

test("a second handoff reuses the open acceptance goal", () => {
	const state = freshState();
	activeDevelopmentGoal(state);
	store.closeGoal(state);
	store.handOffAcceptance(state, ["a → b"]);
	const firstId = state.acceptance!.id;
	// a second development goal, closed, hands more items over
	store.createGoal(state, "开发2", "r");
	state.goal!.status = "active";
	store.closeGoal(state);
	const second = store.handOffAcceptance(state, ["c → d"]);
	assert.ok(second.ok);
	assert.equal(state.acceptance!.id, firstId, "same acceptance goal");
	assert.equal(state.todos.length, 2);
});

test("empty trial list is refused", () => {
	const check = store.validateAcceptanceItems([]);
	assert.equal(check.ok, false);
	assert.match(check.ok ? "" : check.error, /试做清单/);
});

test("an acceptance goal with a failed item cannot close", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "没看到");
	const r = store.closeAcceptanceGoal(state);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.error, /打回/);
	assert.equal(state.acceptance?.status, "active", "stays open until the problem is handled");
});

test("the model can reopen a failed step, never pass it", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "没看到");
	const reopen = store.resetAcceptanceItem(state, id);
	assert.ok(reopen.ok);
	assert.equal(state.todos[0].status, "pending");
	assert.equal(state.todos[0].voidReason, undefined);
	const modelTry = store.completeTodo(state, id, "model");
	assert.equal(modelTry.ok, false, "reopening is not passing");
});

test("the user can overrule a fail with a pass", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "判错了");
	const pass = store.applyUserVerdict(state, id, "pass");
	assert.ok(pass.ok);
	assert.equal(state.todos[0].status, "completed");
	assert.equal(state.todos[0].voidReason, undefined);
});

test("todos carry their origin", () => {
	const state = freshState();
	activeDevelopmentGoal(state);
	store.addTodos(state, [{ text: "干活" }]);
	assert.equal(state.todos[0].origin, "development");
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	assert.equal(state.todos[1].origin, "acceptance");
});

test("a failed item from a closed acceptance goal can be re-judged and reset", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "旧问题");
	// simulate history: the old goal is closed and a new one opens
	state.acceptance!.status = "completed";
	store.createGoal(state, "新验收", "r", "acceptance");

	const reopen = store.resetAcceptanceItem(state, id);
	assert.ok(reopen.ok, "model can send a legacy failed item back");
	assert.equal(state.todos[0].status, "pending");

	store.applyUserVerdict(state, id, "fail", "还是不行");
	const pass = store.applyUserVerdict(state, id, "pass");
	assert.ok(pass.ok, "user can overrule a legacy failed item");
	assert.equal(state.todos[0].status, "completed");
});

test("a legacy failed item blocks closing the new acceptance goal", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "fail", "旧问题");
	state.acceptance!.status = "completed";
	store.createGoal(state, "新验收", "r", "acceptance");
	const r = store.closeAcceptanceGoal(state);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.error, /打回/);
});

test("the last pass closes the acceptance goal", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	const [a, b] = state.todos;
	store.applyUserVerdict(state, a.id, "pass");
	assert.equal(state.acceptance?.status, "active", "still one open item");
	store.applyUserVerdict(state, b.id, "pass");
	assert.equal(state.acceptance?.status, "completed", "empty inbox closes itself");
});

test("a failed item keeps the acceptance goal open", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	const [a, b] = state.todos;
	store.applyUserVerdict(state, a.id, "pass");
	store.applyUserVerdict(state, b.id, "fail", "没看到");
	assert.equal(state.acceptance?.status, "active", "a failure is an open problem");
});

test("parse /loop pass and fail commands", () => {
	assert.deepEqual(store.parseUserVerdictCommand("pass 3"), { kind: "pass", ids: [3] });
	assert.deepEqual(store.parseUserVerdictCommand("pass #3"), { kind: "pass", ids: [3] }, "the widget prints #, accept it");
	assert.deepEqual(store.parseUserVerdictCommand("pass 50-52"), { kind: "pass", ids: [50, 51, 52] });
	assert.deepEqual(store.parseUserVerdictCommand("pass 50,51"), { kind: "pass", ids: [50, 51] });
	assert.deepEqual(store.parseUserVerdictCommand("pass all"), { kind: "pass", ids: "all" });
	assert.deepEqual(store.parseUserVerdictCommand("fail 3 提示没出现"), { kind: "fail", ids: [3], reason: "提示没出现" });
	assert.deepEqual(store.parseUserVerdictCommand("fail 50-52 没看到"), { kind: "fail", ids: [50, 51, 52], reason: "没看到" });
	assert.deepEqual(store.parseUserVerdictCommand("fail all 都没看到"), { kind: "fail", ids: "all", reason: "都没看到" });
	assert.equal(store.parseUserVerdictCommand("pass")?.kind, "error");
	assert.equal(store.parseUserVerdictCommand("fail")?.kind, "error");
	assert.equal(store.parseUserVerdictCommand("close"), null);
});

test("selector parses ranges, lists and all", () => {
	assert.deepEqual(store.parseVerdictSelector("50-52"), [50, 51, 52]);
	assert.deepEqual(store.parseVerdictSelector("#50-#52"), [50, 51, 52]);
	assert.deepEqual(store.parseVerdictSelector("50,51"), [50, 51]);
	assert.deepEqual(store.parseVerdictSelector("50-52,55"), [50, 51, 52, 55]);
	assert.equal(store.parseVerdictSelector("all"), "all");
	assert.equal(store.parseVerdictSelector("52-50"), null, "reversed range refused");
	assert.equal(store.parseVerdictSelector("abc"), null);
});

test("resolve all targets only the open acceptance items", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	store.applyUserVerdict(state, state.todos[0].id, "pass");
	assert.deepEqual(store.resolveVerdictTargets(state, "all"), [state.todos[1].id], "passed items are not targeted again");
});

test("batch fail records the reason on every item", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	for (const id of store.resolveVerdictTargets(state, "all")) {
		store.applyUserVerdict(state, id, "fail", "都没看到");
	}
	assert.ok(state.todos.every((t) => t.status === "voided" && t.voidReason === "都没看到"));
});

test("a cancelled item settles without a pass or a fail", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	const [a, b] = state.todos;
	store.applyUserVerdict(state, a.id, "pass");
	const r = store.cancelAcceptanceItem(state, b.id);
	assert.ok(r.ok, r.ok ? "" : r.error);
	assert.equal(state.todos.find((t) => t.id === b.id)?.status, "cancelled");
	assert.equal(state.acceptance?.status, "completed", "cancel settles the inbox too");
});

test("a passed item cannot be cancelled", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b"]);
	const id = state.todos[0].id;
	store.applyUserVerdict(state, id, "pass");
	const r = store.cancelAcceptanceItem(state, id);
	assert.equal(r.ok, false);
	assert.match(r.ok ? "" : r.error, /已经通过/);
});

test("a failed item can be cancelled when the requirement disappeared", () => {
	const state = freshState();
	store.ensureAcceptanceGoal(state);
	store.addAcceptanceItems(state, ["a → b", "c → d"]);
	const [a, b] = state.todos;
	store.applyUserVerdict(state, a.id, "pass");
	store.applyUserVerdict(state, b.id, "fail", "没看到");
	assert.equal(state.acceptance?.status, "active", "the failure keeps it open");
	const r = store.cancelAcceptanceItem(state, b.id);
	assert.ok(r.ok);
	assert.equal(state.acceptance?.status, "completed", "cancelling the failure settles it");
});
