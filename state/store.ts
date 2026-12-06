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
import { applyTodoMutation, type AddTodoItem } from "./todo-reducer.ts";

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
	branchOpts?: { branchMode?: boolean; branchName?: string; baseBranch?: string },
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
	state.goal = {
		...goal,
		criteria,
		criteriaFrozen: true,
		verifyCommand,
		status: "active",
		activatedAt: now,
		...(branchOpts?.branchMode ? { branchMode: true, branchName: branchOpts.branchName, baseBranch: branchOpts.baseBranch } : {}),
	};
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

/**
 * Todo mutations route through the pure reducer (state/todo-reducer.ts,
 * adapted from rpiv-todo) and commit back in place — the store-wide
 * mutation discipline stays uniform while the todos slice gains the
 * reducer's exhaustive validation: dependency cycles, dangling blockers,
 * sibling batch references, one-way transitions.
 */
export function addTodos(state: LoopState, items: AddTodoItem[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("没有 active goal——todo 必须挂在激活的 goal 下,不允许孤儿 todo。");
	const result = applyTodoMutation(state.todos, "add", { items, goalId: goal.id, now: new Date().toISOString() });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	state.nextTodoId = state.todos.reduce((m, t) => Math.max(m, t.id), 0) + 1;
	if (state.phase === "plan") state.phase = "implement";
	return ok;
}

export function startTodo(state: LoopState, id: number): RuleResult {
	const result = applyTodoMutation(state.todos, "start", { id });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	return ok;
}

export function completeTodo(state: LoopState, id: number): RuleResult {
	const result = applyTodoMutation(state.todos, "complete", { id, now: new Date().toISOString() });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	return ok;
}

export function voidTodo(state: LoopState, id: number, reason: string): RuleResult {
	const result = applyTodoMutation(state.todos, "void", { id, why: reason });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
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
	const unconfirmed = criteriaResults.filter((r) => r.verdict === "unconfirmed");
	for (const u of unconfirmed) {
		if (u.kind === "human") blockers.push(`验收标准 ${u.n} 等人审确认——这条只有用户能判`);
	}

	return {
		criteriaResults,
		evidenceFresh: fresh,
		pendingTodos: openTodos.length,
		canClose: blockers.length === 0 && criteriaResults.every((r) => r.verdict === "pass"),
		blockers,
	};
}

/**
 * Branch mode commit reminder: after completing a step, uncommitted changes
 * mean the step has no committed shape — verification would refuse them
 * anyway. Pure decision so the hint is unit-testable.
 */
export function branchModeCommitHint(state: LoopState, worktreeDirty: boolean): string | null {
	if (!state.goal?.branchMode) return null;
	if (state.goal.status !== "active") return null;
	if (!worktreeDirty) return null;
	return "分支模式:这一步的改动还没提交——用 commit 工具提交(message 你自己写),下一步的验证才认它。";
}

export function closeGoal(state: LoopState): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("没有 active goal 可关闭。");
	goal.status = "completed";
	goal.closedAt = new Date().toISOString();
	state.phase = "done";
	return ok;
}

/**
 * Settle-gate nudge decision for the no-goal case — pure and testable.
 *
 * Habituation rule learned the hard way (the plugin's own dev session got
 * nudged twice with identical text and the second one was already noise):
 * the same wording must never repeat. First fire informs; later fires must
 * escalate with the count, and the count is session-scoped, not per-run —
 * resetting on every agent_start is exactly what made repeats verbatim.
 */
export interface NudgeDecision {
	fire: boolean;
	text: string;
	/** Updated session nudge count to store back. */
	count: number;
}

export function decideNoGoalNudge(input: {
	hasGoal: boolean;
	mutationSeq: number;
	/** Session-scoped count of how many times this nudge already fired. */
	nudgeCount: number;
}): NudgeDecision {
	const { hasGoal, mutationSeq, nudgeCount } = input;
	if (hasGoal || mutationSeq === 0) return { fire: false, text: "", count: nudgeCount };
	const count = nudgeCount + 1;
	const text =
		count === 1
			? `[loop-coding 提示] 这次会话改了 ${mutationSeq} 次文件,但没有立过 goal。` +
				`如果是正经开发任务,应该先用 loop create_goal;如果只是随手快改,忽略这条。`
			: `[loop-coding 提示·第 ${count} 次] 已经提醒过 ${count - 1} 次了:文件修改累计 ${mutationSeq} 次,依然没有 goal。` +
				`我不会再用同样的话烦你——但请你做个明确的选择:` +
				`要么 loop create_goal 把这事管起来,要么直接告诉我"这就是随手快改",我记下了就不催了。`;
	return { fire: true, text, count };
}

/**
 * Human-criterion confirmation with presence verification.
 *
 * Hard lesson from production: ctx.ui.confirm can resolve without any human
 * — the first live close of a human criterion passed while the user was
 * literally asleep. The dialog's resolution is not proof of a person; the
 * only signal the harness cannot fake cheaply is TIME. Nobody reads an
 * acceptance criterion, judges it, and clicks in under two seconds.
 *
 * Caveat honestly noted: a patient attacker model could stall before
 * resolving — but the model never resolves these dialogs itself, the host
 * does, and hosts resolve instantly. Two seconds is the line between
 * "instant auto-resolution" and "plausibly human".
 */
export const MIN_HUMAN_CONFIRM_MS = 2000;

export interface HumanConfirmOutcome {
	confirmed: boolean;
	elapsedMs: number;
	/** True when the dialog resolved suspiciously fast — logged for audit. */
	hollow: boolean;
}

export function judgeHumanConfirm(elapsedMs: number, answeredYes: boolean): HumanConfirmOutcome {
	if (!answeredYes) return { confirmed: false, elapsedMs, hollow: false };
	const hollow = elapsedMs < MIN_HUMAN_CONFIRM_MS;
	return { confirmed: !hollow, elapsedMs, hollow };
}

/** Record a hollow confirmation into the goal's public amendment log. */
export function logHollowConfirm(state: LoopState, criterionN: number, elapsedMs: number): void {
	const goal = state.goal;
	if (!goal) return;
	goal.amendments.push({
		at: state.mutationSeq,
		ts: new Date().toISOString(),
		what: `验收标准 ${criterionN} 的人审确认在 ${elapsedMs}ms 内被解决,快得不可能是人——视为无效确认`,
		why: "宿主环境可能自动解决对话框;用时间验证人性,空心确认不计入且公开存档",
	});
}

/**
 * Nonce-recitation challenge — the actual presence proof.
 *
 * Design corrected by isolated review (which failed the timing-only scheme,
 * rightly): elapsed time is forgeable by any host that adds a sleep, and
 * fast real humans get falsely rejected. A nonce challenge instead exploits
 * the fact that mindless automation does not know the challenge exists:
 * it auto-answers empty or canned input, never the right digits.
 * Threat model honestly scoped: we defend against MINDLESS automation
 * (the harness's convenience auto-resolution), not a malicious host
 * determined to parse dialogs — that would need a privileged channel.
 */
export function makeNonce(): string {
	return String(Math.floor(1000 + Math.random() * 9000));
}

export interface NonceOutcome {
	confirmed: boolean;
	/** User typed nothing / cancelled — indeterminate, not an offense. */
	noAnswer: boolean;
	/** Typed something wrong — evidence of automation or haste; loggable. */
	wrongAnswer: boolean;
}

export function judgeNonceAnswer(input: string | undefined, nonce: string): NonceOutcome {
	if (input === undefined || input.trim() === "") return { confirmed: false, noAnswer: true, wrongAnswer: false };
	if (input.trim() === nonce) return { confirmed: true, noAnswer: false, wrongAnswer: false };
	return { confirmed: false, noAnswer: false, wrongAnswer: true };
}

/** Record a wrong nonce answer into the goal's public amendment log. */
export function logNonceFailure(state: LoopState, criterionN: number, typed: string): void {
	const goal = state.goal;
	if (!goal) return;
	goal.amendments.push({
		at: state.mutationSeq,
		ts: new Date().toISOString(),
		what: `验收标准 ${criterionN} 的 nonce 挑战收到错误答案("${typed.slice(0, 20)}")——像是自动应答,不算人审确认`,
		why: "nonce 复述挑战用于区分真人与自动化:知道挑战内容才能答对;答错说明应答方没有看到对话框内容",
	});
}

// ---------------------------------------------------------------------------
// Settle gate: signature-scoped nudge counting
// Found live: nudgesThisRun reset on every agent_start, so the promised
// "at most 2 times" never engaged — the gate repeated forever at "第 1 次".
// Count per blocker signature instead: same blockers → escalating silence,
// changed blockers → fresh voice, resolved-then-recurred → new problem.
// ---------------------------------------------------------------------------

export interface SettleNudgeState {
	/** signature (join of blockers) → how many times already nudged. */
	counts: Record<string, number>;
}

export const MAX_SETTLE_NUDGES_PER_SIGNATURE = 2;

export function initialSettleNudge(): SettleNudgeState {
	return { counts: {} };
}

/**
 * null signature means "no active blockers this turn" — the record clears,
 * because a recurrence after resolution is a NEW problem, not repetition.
 */
export function decideSettleNudge(
	state: SettleNudgeState,
	signature: string | null,
): { fire: boolean; count: number; next: SettleNudgeState } {
	if (signature === null) return { fire: false, count: 0, next: { counts: {} } };
	const count = (state.counts[signature] ?? 0) + 1;
	const fire = count <= MAX_SETTLE_NUDGES_PER_SIGNATURE;
	return { fire, count, next: { counts: { ...state.counts, [signature]: count } } };
}
