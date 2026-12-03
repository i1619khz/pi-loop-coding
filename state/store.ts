/**
 * pi-loop-coding — state store + policy rules (ORIGINAL, the product itself).
 *
 * Every rule here is a mechanism enforcement of a design decision in
 * docs/design/00-05. This is the layer nothing was harvested for:
 * what counts as done, what evidence is valid, what drift is.
 */

import {
	type Criterion,
	type Goal,
	type LoopState,
	type Todo,
	type VerifyEvidence,
	failureSignature,
	isEvidenceFresh,
} from "./types.ts";

export type RuleResult = { ok: true } | { ok: false; error: string };

const ok: RuleResult = { ok: true };
const err = (error: string): RuleResult => ({ ok: false, error });

// ---------------------------------------------------------------------------
// Goal lifecycle
// ---------------------------------------------------------------------------

export function createGoal(
	state: LoopState,
	title: string,
	requirement: string,
): { state: LoopState; goal: Goal } | { error: string } {
	const existing = state.goal;
	if (existing && (existing.status === "draft" || existing.status === "active")) {
		return {
			error:
				`已有未关闭的 goal(#${existing.id} "${existing.title}",状态 ${existing.status})。` +
				"单活跃规则:必须先显式关闭/作废它,才能立新 goal。",
		};
	}
	const goal: Goal = {
		id: state.nextGoalId,
		title,
		requirement,
		criteria: [],
		criteriaFrozen: false,
		amendments: [],
		status: "draft",
		createdAt: new Date().toISOString(),
	};
	return { state: { ...state, goal, nextGoalId: state.nextGoalId + 1 }, goal };
}

/**
 * Activate a draft goal: freeze acceptance criteria. Hard rules from doc 05:
 * - 3-7 criteria;
 * - every criterion carries a verification-method tag (enforced by type);
 * - machine criteria need a verify command resolved.
 */
export function activateGoal(
	state: LoopState,
	criteria: Criterion[],
	verifyCommand?: string[],
): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "draft") return err("没有草案态的 goal 可激活。");
	if (criteria.length < 3) return err(`验收标准只有 ${criteria.length} 条——少于 3 条多半是需求没想清,回去澄清。`);
	if (criteria.length > 7)
		return err(`验收标准 ${criteria.length} 条超过上限 7——goal 太大,拆成多个串行 goal。`);
	if (criteria.some((c) => c.kind === "machine") && !verifyCommand?.length) {
		return err("存在 [machine] 类标准但未提供验证命令——机器验收必须绑定可执行命令。");
	}
	const now = new Date().toISOString();
	state.goal = { ...goal, criteria, criteriaFrozen: true, verifyCommand, status: "active", activatedAt: now };
	state.phase = "plan";
	return ok;
}

/** Amend frozen criteria — must be explicit, logged, never silent (doc 05). */
export function amendCriteria(state: LoopState, what: string, why: string, updated: Criterion[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("只有 active 状态的 goal 可以修订验收标准。");
	if (!why.trim()) return err("修订验收标准必须显式说明理由(why)——这是防漂移机制,不是形式主义。");
	goal.amendments.push({ at: state.mutationSeq, ts: new Date().toISOString(), what, why });
	goal.criteria = updated;
	return ok;
}

/** Abandon the goal — explicit, reason mandatory, record stays in the ledger. */
export function abandonGoal(state: LoopState, reason: string): RuleResult {
	const goal = state.goal;
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) return err("没有进行中的 goal 可作废。");
	if (!reason.trim()) return err("作废 goal 必须给理由——显式性原则:作废是合法决定,沉默消失才不是。");
	goal.status = "abandoned";
	goal.abandonReason = reason;
	goal.closedAt = new Date().toISOString();
	state.phase = "intake";
	return ok;
}

// ---------------------------------------------------------------------------
// Todo lifecycle — the step ledger
// ---------------------------------------------------------------------------

export function addTodos(state: LoopState, items: { text: string; rework?: boolean }[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("没有 active goal——todo 必须挂在激活的 goal 下,不允许孤儿 todo。");
	for (const item of items) {
		state.todos.push({
			id: state.nextTodoId++,
			goalId: goal.id,
			text: item.text,
			status: "pending",
			rework: item.rework ?? false,
			createdAt: new Date().toISOString(),
		});
	}
	if (state.phase === "plan") state.phase = "implement";
	return ok;
}

export function startTodo(state: LoopState, id: number): RuleResult {
	const todo = state.todos.find((t) => t.id === id);
	if (!todo) return err(`todo #${id} 不存在。`);
	if (todo.status !== "pending") return err(`todo #${id} 状态是 ${todo.status},只有 pending 可以开始。`);
	const inProgress = state.todos.filter((t) => t.status === "in_progress");
	if (inProgress.length > 0) {
		return err(
			`todo #${inProgress[0].id} 仍在进行中——单 in_progress 规则:` +
				"先完成或显式作废它,再开始下一个。一步一个,不许并行滑动。",
		);
	}
	todo.status = "in_progress";
	return ok;
}

export function completeTodo(state: LoopState, id: number): RuleResult {
	const todo = state.todos.find((t) => t.id === id);
	if (!todo) return err(`todo #${id} 不存在。`);
	if (todo.status !== "in_progress") return err(`todo #${id} 不在进行中(状态 ${todo.status})。`);
	todo.status = "completed";
	todo.completedAt = new Date().toISOString();
	return ok;
}

export function voidTodo(state: LoopState, id: number, reason: string): RuleResult {
	const todo = state.todos.find((t) => t.id === id);
	if (!todo) return err(`todo #${id} 不存在。`);
	if (todo.status === "completed") return err("已完成的 todo 不能作废——它已入账,要改就追加返工项。");
	if (!reason.trim()) return err("作废必须带理由——显式性原则落进账本。");
	todo.status = "voided";
	todo.voidReason = reason;
	return ok;
}

// ---------------------------------------------------------------------------
// Verification — evidence is produced by pi.exec, never by the model
// ---------------------------------------------------------------------------

export function recordEvidence(state: LoopState, ev: Omit<VerifyEvidence, "id" | "goalId" | "mutationSeq" | "at">): VerifyEvidence {
	const evidence: VerifyEvidence = {
		...ev,
		id: state.nextEvidenceId++,
		goalId: state.goal?.id ?? 0,
		mutationSeq: state.mutationSeq,
		at: new Date().toISOString(),
	};
	state.evidence.push(evidence);
	// Circuit bookkeeping
	if (evidence.exitCode === 0) {
		state.circuitFailures = 0;
		state.lastFailureSignature = undefined;
	} else {
		const sig = failureSignature(evidence.outputTail);
		state.circuitFailures = sig === state.lastFailureSignature ? state.circuitFailures + 1 : 1;
		state.lastFailureSignature = sig;
	}
	return evidence;
}

/** Register a mutation (edit/write) — invalidates all prior evidence implicitly. */
export function registerMutation(state: LoopState): void {
	state.mutationSeq++;
}

// ---------------------------------------------------------------------------
// Goal closure — reconciliation, not declaration (doc 04 rule 2)
// ---------------------------------------------------------------------------

export interface ReconciliationReport {
	criteriaResults: { n: number; kind: string; text: string; verdict: "pass" | "fail" | "unconfirmed"; detail: string }[];
	evidenceFresh: boolean;
	pendingTodos: number;
	canClose: boolean;
	blockers: string[];
}

/**
 * Reconcile the goal against frozen criteria. The model's say-so carries
 * no weight here: machine criteria need fresh green evidence, human criteria
 * need user confirmation, review criteria need the review verdict (wired in
 * the review phase — until then they report unconfirmed).
 */
export function reconcileGoal(state: LoopState, opts: { humanConfirmed: number[]; reviewPassed: boolean | undefined }): ReconciliationReport {
	const goal = state.goal;
	if (!goal) return { criteriaResults: [], evidenceFresh: false, pendingTodos: 0, canClose: false, blockers: ["无 active goal"] };

	const latestGreen = [...state.evidence].reverse().find((e) => e.goalId === goal.id && e.exitCode === 0);
	const fresh = latestGreen ? isEvidenceFresh(latestGreen, state) : false;
	const blockers: string[] = [];

	const criteriaResults = goal.criteria.map((c) => {
		if (c.kind === "machine") {
			if (!latestGreen) return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: "无任何通过的验证证据" };
			if (!fresh)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "fail" as const,
					detail: `证据已过期:验证后又发生了 ${state.mutationSeq - latestGreen.mutationSeq} 次编辑`,
				};
			if (c.proof && !latestGreen.outputTail.includes(c.proof))
				return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: `验证输出中未见具名用例 "${c.proof}"` };
			return { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: `exit 0,mutationSeq 匹配(${latestGreen.mutationSeq})` };
		}
		if (c.kind === "review") {
			return opts.reviewPassed === true
				? { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "review 判定通过" }
				: { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "review 未通过或未执行" };
		}
		// human
		return opts.humanConfirmed.includes(c.n)
			? { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "用户已确认" }
			: { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "未经用户确认" };
	});

	if (!fresh) blockers.push("无新鲜的全绿验证证据(verify 后不能再有任何编辑)");
	if (opts.reviewPassed !== true) blockers.push("review 未通过");
	const openTodos = state.todos.filter((t) => t.goalId === goal.id && (t.status === "pending" || t.status === "in_progress"));
	if (openTodos.length > 0) blockers.push(`还有 ${openTodos.length} 个 todo 未完成/未作废`);
	const failed = criteriaResults.filter((r) => r.verdict === "fail");
	if (failed.length > 0) blockers.push(`${failed.length} 条验收标准判定失败`);

	return {
		criteriaResults,
		evidenceFresh: fresh,
		pendingTodos: openTodos.length,
		canClose: blockers.length === 0 && criteriaResults.every((r) => r.verdict === "pass"),
		blockers,
	};
}

export function closeGoal(state: LoopState): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("没有 active goal 可关闭。");
	goal.status = "completed";
	goal.closedAt = new Date().toISOString();
	state.phase = "done";
	return ok;
}
