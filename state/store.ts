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
				`已经有一个进行中的 goal(#${existing.id} "${existing.title}",状态 ${existing.status})。` +
				"一次只做一个目标:先把它做完或作废,才能立新的。",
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
	// Mutate in place like every other state function — returning a fresh
	// object here once caused the new goal to be silently discarded at the
	// call site (the whole ledger appeared write-only in e2e testing).
	state.goal = goal;
	state.nextGoalId = goal.id + 1;
	return { state, goal };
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
	if (criteria.length < 3) return err(`验收标准只有 ${criteria.length} 条——少于 3 条,多半是需求还没想清楚,先回去和用户确认。`);
	if (criteria.length > 7)
		return err(`验收标准有 ${criteria.length} 条,超过 7 条上限——这个 goal 太大了,拆成几个小 goal 一个接一个做。`);
	if (criteria.some((c) => c.kind === "machine") && !verifyCommand?.length) {
		return err("有 [machine] 类标准但没给验证命令——机器能验的标准必须配一条能跑的命令。");
	}
	const now = new Date().toISOString();
	state.goal = { ...goal, criteria, criteriaFrozen: true, verifyCommand, status: "active", activatedAt: now };
	state.phase = "plan";
	return ok;
}

/** Amend frozen criteria — must be explicit, logged, never silent (doc 05). */
/** Verification strength order: human > review > machine. */
function kindStrength(k: Criterion["kind"]): number {
	return k === "human" ? 3 : k === "review" ? 2 : 1;
}

/**
 * Detect whether updated criteria are weaker than the frozen ones:
 * any criterion that lost strength, or any criterion that vanished
 * (texts matched loosely by number — n is stable across amendments).
 */
function detectDowngrade(before: Criterion[], after: Criterion[]): boolean {
	for (const b of before) {
		const a = after.find((x) => x.n === b.n);
		if (!a) return true; // criterion removed entirely
		if (kindStrength(a.kind) < kindStrength(b.kind)) return true; // weakened kind
	}
	return false;
}

export function amendCriteria(state: LoopState, what: string, why: string, updated: Criterion[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("只有 active 状态的 goal 可以修改验收标准。");
	if (!why.trim()) return err("修改验收标准必须写原因(why)——防止做着做着悄悄降低标准。");
	const downgrade = updated.length > 0 && detectDowngrade(goal.criteria, updated);
	goal.amendments.push({ at: state.mutationSeq, ts: new Date().toISOString(), what, why, downgrade });
	if (updated.length) goal.criteria = updated;
	return ok;
}

/**
 * Update the verify command. Deliberately NOT part of criteria amendment:
 * a command becoming outdated (wrong path, shell wrapper) is normal ops,
 * not a relaxation of standards — but it still must be logged explicitly.
 */
export function updateVerifyCommand(state: LoopState, command: string[], why: string): RuleResult {
	const goal = state.goal;
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) return err("没有进行中的 goal。");
	if (!command.length) return err("验证命令不能为空。");
	if (!why.trim()) return err("换验证命令也要写原因(why)——比如旧命令在此环境跑不起来。");
	goal.amendments.push({ at: state.mutationSeq, ts: new Date().toISOString(), what: `验证命令改为 ${JSON.stringify(command)}`, why });
	goal.verifyCommand = command;
	return ok;
}

/** Abandon the goal — explicit, reason mandatory, record stays in the ledger. */
export function abandonGoal(state: LoopState, reason: string): RuleResult {
	const goal = state.goal;
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) return err("没有进行中的 goal 可作废。");
	if (!reason.trim()) return err("作废 goal 必须写原因——放弃是允许的,不声不响地消失才是不允许的。");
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
			`todo #${inProgress[0].id} 还在做——一次只做一步:` +
				"先把它做完或作废,再开始下一步。",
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
	if (todo.status === "completed") return err("已经做完的步骤不能作废——如果后来发现有问题,应该追加一个返工步骤。");
	if (!reason.trim()) return err("作废必须写原因,留在记录里。");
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
/** Record an isolated review verdict. */
export function recordReview(state: LoopState, verdict: import("./types.ts").ReviewVerdict): void {
	state.review = verdict;
}

/** The review is fresh iff no mutation happened after it. */
export function isReviewFresh(state: LoopState): boolean {
	return state.review !== undefined && state.review.mutationSeq === state.mutationSeq && state.review.passed && !state.review.unreliable;
}

export function reconcileGoal(state: LoopState, opts: { humanConfirmed: number[] }): ReconciliationReport {
	const goal = state.goal;
	if (!goal) return { criteriaResults: [], evidenceFresh: false, pendingTodos: 0, canClose: false, blockers: ["无 active goal"] };

	const latestGreen = [...state.evidence].reverse().find((e) => e.goalId === goal.id && e.exitCode === 0);
	const fresh = latestGreen ? isEvidenceFresh(latestGreen, state) : false;
	const blockers: string[] = [];

	const criteriaResults = goal.criteria.map((c) => {
		if (c.kind === "machine") {
			if (!latestGreen) return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: "还没有任何通过的验证记录" };
			if (!fresh)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "fail" as const,
					detail: `验证已过期:跑完验证后又改了 ${state.mutationSeq - latestGreen.mutationSeq} 次文件`,
				};
			if (c.proof && !latestGreen.outputTail.includes(c.proof))
				return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: `验证输出中未见具名用例 "${c.proof}"` };
			return { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: `exit 0,且验证之后没再改过文件` };
		}
		if (c.kind === "review") {
			const rv = state.review;
			if (!rv) return { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "还没有做过 review" };
			if (rv.mutationSeq !== state.mutationSeq)
				return { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "review 已过期:审查之后又改过文件,需要重新 review" };
			if (rv.unreliable) return { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "review 输出无法解析,不能作数" };
			if (!rv.passed) {
				const note = rv.perCriterion.find((p) => p.n === c.n)?.note;
				return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: `review 判定不通过${note ? `:${note}` : ""}` };
			}
			return { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "review 判定通过" };
		}
		// human
		return opts.humanConfirmed.includes(c.n)
			? { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "用户已确认" }
			: { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "未经用户确认" };
	});

	if (!fresh) blockers.push("无新鲜的全绿验证记录(verify 后不能再有任何编辑)");
	if (goal.criteria.some((c) => c.kind === "review") && !isReviewFresh(state)) blockers.push("review 未通过或已过期");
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
