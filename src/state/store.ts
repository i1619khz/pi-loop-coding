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
	type GoalKind,
	type LoopState,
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
	kind: GoalKind = "development",
): { state: LoopState; goal: Goal } | { error: string } {
	// Acceptance goals live in their own slot and are born active: their
	// acceptance criteria are the todo list, not a frozen set of standards.
	if (kind === "acceptance") {
		const existing = state.acceptance;
		if (existing && (existing.status === "draft" || existing.status === "active")) {
			return {
				error:
					`there is already an open acceptance goal (#${existing.id} "${existing.title}", status ${existing.status}). ` +
					"finish it before starting a new one.",
			};
		}
		const now = new Date().toISOString();
		const goal: Goal = {
			id: state.nextGoalId,
			kind: "acceptance",
			title,
			requirement,
			criteria: [],
			criteriaFrozen: true,
			amendments: [],
			status: "active",
			createdAt: now,
			activatedAt: now,
		};
		state.acceptance = goal;
		state.nextGoalId = goal.id + 1;
		return { state, goal };
	}
	const existing = state.goal;
	if (existing && (existing.status === "draft" || existing.status === "active")) {
		return {
			error:
				`there is already an active goal (#${existing.id} "${existing.title}", status ${existing.status}). ` +
				"one goal at a time: finish it or abandon it before starting a new one.",
		};
	}
	const goal: Goal = {
		id: state.nextGoalId,
		kind,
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
 * The acceptance goal is the user's inbox: one open goal, many verdicts.
 * A development goal closing hands its acceptance items here; the next
 * development goal can start immediately — this one never blocks it.
 */
export function ensureAcceptanceGoal(state: LoopState): Goal {
	const existing = state.acceptance;
	if (existing && existing.status === "active") return existing;
	const r = createGoal(state, "待验收", "用户逐条试用开发交付的验收项", "acceptance");
	if ("error" in r) {
		// The caller closes the development goal first, so an open acceptance
		// goal here is a programming error, not a user-facing refusal.
		throw new Error(r.error);
	}
	return r.goal;
}

/** Pure check for the trial list — run before closing, so a bad list never strands a closed goal. */
export function validateAcceptanceItems(items: string[]): RuleResult {
	if (items.length === 0)
		return err("a delivery without a trial list is a claim, not a delivery — pass acceptance items as «动作 → 预期».");
	const bad = items.find((text) => {
		const [action, expected] = text.split("→");
		return !action?.trim() || !expected?.trim();
	});
	if (bad) return err(`acceptance item "${bad}" must read «动作 → 预期» — what the user does, then what they should see.`);
	return ok;
}

/**
 * Hand a closed development goal's trial list to the user's inbox. The
 * development goal is already closed when this runs; the acceptance goal
 * is created on demand and never blocks the next development goal.
 */
export function handOffAcceptance(state: LoopState, items: string[]): RuleResult {
	const check = validateAcceptanceItems(items);
	if (!check.ok) return check;
	ensureAcceptanceGoal(state);
	return addAcceptanceItems(state, items);
}

/**
 * Activate a draft goal: freeze acceptance criteria. Hard rules from doc 05:
 * - 3-7 criteria;
 * - every criterion carries a verification-method tag (enforced by type);
 * - machine criteria need a verify command resolved.
 */
/**
 * Criteria may arrive as bare text: the plugin fills the ordinal and the
 * kind. The model writes the requirement, not the bookkeeping.
 */
export type CriterionInput = string | Criterion;

export function normalizeCriteria(input: CriterionInput[]): Criterion[] {
	return input.map((c, i) =>
		typeof c === "string" ? { n: i + 1, kind: "machine", text: c } : { ...c, n: i + 1 },
	);
}

/**
 * Everything activation can refuse, checked before anything is changed.
 * The tool layer runs this FIRST so a refused activation leaves no branch
 * behind and no goal frozen into a state it can't be activated from.
 */
export function validateActivation(state: LoopState, criteria: Criterion[], verifyCommand?: string[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "draft") return err("no draft goal to activate.");
	// Acceptance goals are judged by their todo list, not by frozen criteria —
	// the 3-7 rule is a development-goal rule.
	if (goal.kind === "acceptance") return ok;
	if (criteria.length < 3)
		return err(
			`only ${criteria.length} criteria — fewer than 3 usually means the requirement isn't clear yet; go back and confirm with the user.`,
		);
	if (criteria.length > 7)
		return err(
			`${criteria.length} criteria exceeds the 7-criterion cap — this goal is too big; split it into smaller goals and do them one at a time.`,
		);
	if (criteria.some((c) => c.kind === "machine") && !verifyCommand?.length) {
		return err("[machine] criteria exist but no verify command was given — machine-verifiable criteria need a runnable command.");
	}
	if (goal.kind === "development" && criteria.some((c) => c.kind === "human")) {
		return err(
			"development goals take machine/review criteria only — human acceptance belongs in the acceptance goal, where the user closes each step with /loop pass or /loop fail.",
		);
	}
	return ok;
}

export function activateGoal(
	state: LoopState,
	criteria: Criterion[],
	verifyCommand?: string[],
	branchOpts?: { branchMode?: boolean; branchName?: string; baseBranch?: string },
): RuleResult {
	const check = validateActivation(state, criteria, verifyCommand);
	if (!check.ok) return check;
	const goal = state.goal!;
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
	if (!goal || goal.status !== "active") return err("only an active goal can have its criteria amended.");
	if (!why.trim())
		return err("amending criteria requires a reason (why) — quietly lowering standards mid-work is the fraud this prevents.");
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
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) return err("no active goal.");
	if (!command.length) return err("the verify command can't be empty.");
	if (!why.trim())
		return err("changing the verify command also needs a reason (why) — e.g. the old one doesn't run in this environment.");
	goal.amendments.push({
		at: state.mutationSeq,
		ts: new Date().toISOString(),
		what: `verify command changed to ${JSON.stringify(command)}`,
		why,
	});
	goal.verifyCommand = command;
	return ok;
}

/** Abandon the goal — explicit, reason mandatory, record stays in the ledger. */
export function abandonGoal(state: LoopState, reason: string): RuleResult {
	const goal = state.goal;
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) return err("no active goal to abandon.");
	if (!reason.trim()) return err("abandoning requires a reason — quitting is allowed, silently disappearing is not.");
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
/**
 * Acceptance steps are instructions for a person, not work items for the
 * model: each must say what the user does and what they should see. The
 * arrow is the format — «动作 → 预期». A step that reads «确认功能正常»
 * cannot be tried, so it is refused at the door.
 */
function acceptanceFormatGate(goal: Goal, items: AddTodoItem[]): RuleResult {
	if (goal.kind !== "acceptance") return ok;
	const bad = items.find((it) => {
		const [action, expected] = it.text.split("→");
		return !action?.trim() || !expected?.trim();
	});
	if (bad) {
		return err(
			`acceptance step "${bad.text}" isn't something the user can try — write it as «动作 → 预期», e.g. «没目标时让我改文件 → 看到拒绝提示».`,
		);
	}
	return ok;
}

export function addTodos(state: LoopState, items: AddTodoItem[]): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active")
		return err("no active goal — todos must hang under an activated goal, orphan todos are not allowed.");
	const format = acceptanceFormatGate(goal, items);
	if (!format.ok) return format;
	const result = applyTodoMutation(state.todos, "add", {
		items: items.map((item) => ({ ...item, origin: "development" as const })),
		goalId: goal.id,
		now: new Date().toISOString(),
	});
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	state.nextTodoId = state.todos.reduce((m, t) => Math.max(m, t.id), 0) + 1;
	if (state.phase === "plan") state.phase = "implement";
	return ok;
}

/** Add trial items to the acceptance goal — the one todo list the model may write but never close. */
export function addAcceptanceItems(state: LoopState, items: string[]): RuleResult {
	const goal = state.acceptance;
	if (!goal || goal.status !== "active") return err("no active acceptance goal — items arrive when a development goal closes.");
	const format = acceptanceFormatGate(
		goal,
		items.map((text) => ({ text })),
	);
	if (!format.ok) return format;
	const result = applyTodoMutation(state.todos, "add", {
		items: items.map((text) => ({ text, origin: "acceptance" as const })),
		goalId: goal.id,
		now: new Date().toISOString(),
	});
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	state.nextTodoId = state.todos.reduce((m, t) => Math.max(m, t.id), 0) + 1;
	return ok;
}

export function startTodo(state: LoopState, id: number): RuleResult {
	const result = applyTodoMutation(state.todos, "start", { id });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	const todo = state.todos.find((t) => t.id === id);
	if (todo) todo.startedActionSeq = state.actionSeq;
	return ok;
}

/** Who is giving the verdict on a step. Acceptance steps only take the user's. */
export type VerdictBy = "model" | "user";

/**
 * Acceptance goals are the user's to close, one step at a time. The model
 * writes the checklist; only the person who tried each item can say it
 * passed or failed. Enforced here, not in the tool, so every path obeys.
 */
function acceptanceVerdictGate(state: LoopState, id: number, by: VerdictBy): RuleResult {
	const todo = state.todos.find((t) => t.id === id);
	if (todo && state.acceptance?.id === todo.goalId && by !== "user") {
		return err(
			"acceptance steps are the user's verdict — the model can't close them. Ask the user to run /loop pass <id> or /loop fail <id> <reason>.",
		);
	}
	return ok;
}

export function completeTodo(state: LoopState, id: number, by: VerdictBy = "model"): RuleResult {
	const gate = acceptanceVerdictGate(state, id, by);
	if (!gate.ok) return gate;
	// A start followed by nothing is a backfilled record, not a step that ran.
	// The work must happen between start_todo and complete_todo.
	const todo = state.todos.find((t) => t.id === id);
	if (todo?.startedActionSeq !== undefined && state.actionSeq <= todo.startedActionSeq) {
		return err(
			`step #${id} hasn't done anything since it was started — start_todo, do the work, then complete_todo. Don't backfill the start after the work is done.`,
		);
	}
	// No report: the todo already says what the step was for, and «我做了这件事»
	// is the step's own title read back. Completion is the record.
	const result = applyTodoMutation(state.todos, "complete", { id, now: new Date().toISOString() });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	return ok;
}

export function voidTodo(state: LoopState, id: number, reason: string, by: VerdictBy = "model"): RuleResult {
	const gate = acceptanceVerdictGate(state, id, by);
	if (!gate.ok) return gate;
	const result = applyTodoMutation(state.todos, "void", { id, why: reason });
	if (result.op.kind === "error") return err(result.op.message);
	state.todos = result.todos;
	return ok;
}

/**
 * The user's verdict on an acceptance step. Pass closes it, fail voids it
 * with a reason — a failure without a reason is a dead end for the model.
 */
/**
 * Close the acceptance goal once every item passed — an empty inbox
 * shouldn't need a command. A failed item keeps it open: that is still
 * the user's problem, not a completed record.
 */
export function autoCloseAcceptanceIfDone(state: LoopState): boolean {
	const goal = state.acceptance;
	if (!goal || goal.status !== "active") return false;
	const items = state.todos.filter((t) => t.goalId === goal.id);
	if (items.length === 0) return false;
	// A cancelled item is settled too: the requirement disappeared, which is
	// a conclusion, not an open question.
	if (!items.every((t) => t.status === "completed" || t.status === "cancelled")) return false;
	return closeAcceptanceGoal(state).ok;
}

/**
 * Retire an acceptance item whose requirement disappeared — not a failure,
 * not a pass. A pass is a record and cannot be cancelled; a failed item can
 * be cancelled when the problem it describes no longer exists.
 */
export function cancelAcceptanceItem(state: LoopState, id: number): RuleResult {
	const todo = state.todos.find((t) => t.id === id && t.origin === "acceptance");
	if (!todo) return err(`no acceptance step #${id}.`);
	if (todo.status === "completed") return err(`step #${id} already passed — a pass is a record, not a draft.`);
	if (todo.status === "cancelled") return err(`step #${id} is already cancelled.`);
	todo.status = "cancelled";
	todo.voidReason = undefined;
	autoCloseAcceptanceIfDone(state);
	return ok;
}

export function applyUserVerdict(state: LoopState, id: number, verdict: "pass" | "fail", reason?: string): RuleResult {
	// Find by origin, not by the current goal: a failed item from a closed
	// acceptance goal is still the user's to judge, and must not be lost.
	const todo = state.todos.find((t) => t.id === id && t.origin === "acceptance");
	if (!todo) return err(`no acceptance step #${id}.`);
	// The user may overrule an earlier verdict — a mistaken fail can become a
	// pass, and a mistaken pass can become a fail. The model has no such path.
	if (verdict === "pass") {
		todo.status = "completed";
		todo.completedAt = new Date().toISOString();
		todo.voidReason = undefined;
		autoCloseAcceptanceIfDone(state);
		return ok;
	}
	if (!reason?.trim()) return err("a failed acceptance step needs a reason — say what went wrong, the model fixes from that.");
	todo.status = "voided";
	todo.voidReason = reason;
	return ok;
}

/**
 * Send a failed step back for a re-judge. The model can do this after fixing
 * the problem, but it can never mark the step as passed — the verdict stays
 * the user's.
 */
export function resetAcceptanceItem(state: LoopState, id: number): RuleResult {
	const todo = state.todos.find((t) => t.id === id && t.origin === "acceptance");
	if (!todo) return err(`no acceptance step #${id}.`);
	if (todo.status === "pending") return err(`step #${id} is already waiting for a verdict.`);
	if (todo.status !== "voided") return err(`only a failed step can be sent back — #${id} is ${todo.status}.`);
	todo.status = "pending";
	todo.voidReason = undefined;
	return ok;
}

export type UserVerdictCommand =
	| { kind: "pass"; ids: number[] | "all" }
	| { kind: "fail"; ids: number[] | "all"; reason: string }
	| { kind: "error"; message: string }
	| null;

/** One selector: 27, #27, 50-52, #50-#52, 50,51,52, or all. */
export function parseVerdictSelector(raw: string): number[] | "all" | null {
	const s = raw.trim();
	if (s === "all") return "all";
	const parts = s
		.split(",")
		.map((p) => p.trim())
		.filter(Boolean);
	if (parts.length === 0) return null;
	const ids: number[] = [];
	for (const part of parts) {
		const range = part.match(/^#?(\d+)\s*[-~]\s*#?(\d+)$/);
		if (range) {
			const start = Number(range[1]);
			const end = Number(range[2]);
			if (start > end) return null;
			for (let i = start; i <= end; i++) ids.push(i);
			continue;
		}
		const single = part.match(/^#?(\d+)$/);
		if (!single) return null;
		ids.push(Number(single[1]));
	}
	return ids.length ? [...new Set(ids)] : null;
}

/** Parse `/loop pass 3`, `/loop pass 50-52`, `/loop pass all`, `/loop fail 3 原因`. Pure, exported for tests. */
export function parseUserVerdictCommand(args: string): UserVerdictCommand {
	const trimmed = args.trim();
	const pass = trimmed.match(/^pass\s+(.+)$/);
	if (pass) {
		const sel = parseVerdictSelector(pass[1]);
		if (!sel) return { kind: "error", message: "用法:/loop pass <编号|50-52|50,51|all>" };
		return { kind: "pass", ids: sel };
	}
	const fail = trimmed.match(/^fail\s+(\S+)\s+([\s\S]+)$/);
	if (fail) {
		const sel = parseVerdictSelector(fail[1]);
		if (!sel) return { kind: "error", message: "用法:/loop fail <编号|50-52|all> <哪里不对>" };
		return { kind: "fail", ids: sel, reason: fail[2].trim() };
	}
	if (/^pass\b/.test(trimmed)) return { kind: "error", message: "用法:/loop pass <编号|50-52|50,51|all>" };
	if (/^fail\b/.test(trimmed)) return { kind: "error", message: "用法:/loop fail <编号|50-52|all> <哪里不对>" };
	return null;
}

/** Resolve a selector to concrete ids: "all" means every open acceptance item. */
export function resolveVerdictTargets(state: LoopState, ids: number[] | "all"): number[] {
	if (ids === "all") {
		// "all" covers everything still undecided, failures included: a failed
		// item can be re-judged as passed, or dropped when the requirement
		// disappeared.
		return state.todos
			.filter((t) => t.origin === "acceptance" && (t.status === "pending" || t.status === "in_progress" || t.status === "voided"))
			.map((t) => t.id);
	}
	return ids;
}

// ---------------------------------------------------------------------------
// Verification — evidence is produced by pi.exec, never by the model
// ---------------------------------------------------------------------------

export function recordEvidence(
	state: LoopState,
	ev: Omit<VerifyEvidence, "id" | "goalId" | "mutationSeq" | "at" | "proofHits">,
	fullOutput?: string,
): VerifyEvidence {
	// Judge named proofs NOW, against the complete output — the stored tail
	// is a debugging artifact, not evidence material. Proofs are part of the
	// frozen contract; their hit verdict must be captured when the full truth
	// is still in hand, or growing suites convict innocent runs post-hoc.
	const proofHits: Record<number, boolean> = {};
	if (fullOutput !== undefined) {
		for (const c of state.goal?.criteria ?? []) {
			if (c.kind === "machine" && c.proof) proofHits[c.n] = fullOutput.includes(c.proof);
		}
	}
	const evidence: VerifyEvidence = {
		...ev,
		id: state.nextEvidenceId++,
		goalId: state.goal?.id ?? 0,
		mutationSeq: state.mutationSeq,
		at: new Date().toISOString(),
		...(Object.keys(proofHits).length > 0 ? { proofHits } : {}),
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

/** Every tool result that isn't the loop tool itself counts as an action. */
export function registerAction(state: LoopState): void {
	state.actionSeq++;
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
	if (!goal) return { criteriaResults: [], evidenceFresh: false, pendingTodos: 0, canClose: false, blockers: ["no active goal"] };

	// A goal whose criteria are all human/review has no machine check to run —
	// demanding a green verify record for it is a locked door with no key:
	// activateGoal rightly doesn't require a verify command for such goals,
	// so no evidence can ever exist. Only ask for evidence when a machine
	// criterion actually needs it.
	const needsMachineEvidence = goal.criteria.some((c) => c.kind === "machine");
	const latestGreen = needsMachineEvidence
		? [...state.evidence].reverse().find((e) => e.goalId === goal.id && e.exitCode === 0)
		: undefined;
	const fresh = latestGreen ? isEvidenceFresh(latestGreen, state) : false;
	const blockers: string[] = [];
	// A development goal without criteria is not a goal — direct construction
	// or old data can produce one, and closing it would be a hollow pass.
	if (goal.kind === "development" && goal.criteria.length === 0)
		blockers.push("development goal has no acceptance criteria — nothing to verify");

	const criteriaResults = goal.criteria.map((c) => {
		if (c.kind === "machine") {
			if (!latestGreen)
				return { n: c.n, kind: c.kind, text: c.text, verdict: "fail" as const, detail: "no passing verify record yet" };
			if (!fresh)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "fail" as const,
					detail: `verify expired: ${state.mutationSeq - latestGreen.mutationSeq} file edit(s) happened after the green run`,
				};
			// proofHits is the authoritative machine judgment frozen at capture
			// time; falling back to tail-scanning only for evidence captured
			// before this mechanism existed.
			const proofMiss =
				latestGreen.proofHits?.[c.n] === false ||
				(latestGreen.proofHits === undefined && c.proof && !latestGreen.outputTail.includes(c.proof));
			if (c.proof && proofMiss)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "fail" as const,
					detail: `verify output lacks the named proof "${c.proof}"`,
				};
			return { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: `exit 0, and no file edits since` };
		}
		if (c.kind === "review") {
			const rv = state.review;
			if (!rv) return { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "no review yet" };
			if (rv.mutationSeq !== state.mutationSeq)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "unconfirmed" as const,
					detail: "review expired: files changed after the review — review again",
				};
			if (rv.unreliable)
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "unconfirmed" as const,
					detail: "review output unparseable — doesn't count",
				};
			if (!rv.passed) {
				const note = rv.perCriterion.find((p) => p.n === c.n)?.note;
				return {
					n: c.n,
					kind: c.kind,
					text: c.text,
					verdict: "fail" as const,
					detail: `review verdict: fail${note ? `: ${note}` : ""}`,
				};
			}
			return { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "review verdict: pass" };
		}
		// human
		return opts.humanConfirmed.includes(c.n)
			? { n: c.n, kind: c.kind, text: c.text, verdict: "pass" as const, detail: "user confirmed" }
			: { n: c.n, kind: c.kind, text: c.text, verdict: "unconfirmed" as const, detail: "not yet user-confirmed" };
	});

	if (needsMachineEvidence && !fresh) blockers.push("no fresh all-green verify record (no edits allowed after verify)");
	if (goal.criteria.some((c) => c.kind === "review") && !isReviewFresh(state)) blockers.push("review not passed or expired");
	const openTodos = state.todos.filter((t) => t.goalId === goal.id && (t.status === "pending" || t.status === "in_progress"));
	if (openTodos.length > 0) blockers.push(`${openTodos.length} todo(s) still open (not completed or voided)`);
	const failed = criteriaResults.filter((r) => r.verdict === "fail");
	if (failed.length > 0) blockers.push(`${failed.length} acceptance criterion(s) failing`);
	const unconfirmed = criteriaResults.filter((r) => r.verdict === "unconfirmed");
	for (const u of unconfirmed) {
		if (u.kind === "human") blockers.push(`criterion ${u.n} awaits human confirmation — only the user can judge this one`);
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
	return "branch mode: this step's changes aren't committed yet — use the commit tool (you write the message) so the next verify counts them.";
}

export function closeGoal(state: LoopState): RuleResult {
	const goal = state.goal;
	if (!goal || goal.status !== "active") return err("no active goal to close.");
	goal.status = "completed";
	goal.closedAt = new Date().toISOString();
	state.phase = "done";
	return ok;
}

/** Close the user's inbox — allowed only after every step has a verdict. */
export function closeAcceptanceGoal(state: LoopState): RuleResult {
	const goal = state.acceptance;
	if (!goal || goal.status !== "active") return err("no active acceptance goal to close.");
	const open = state.todos.filter((t) => t.goalId === goal.id && (t.status === "pending" || t.status === "in_progress"));
	if (open.length > 0) return err(`acceptance has ${open.length} step(s) without a verdict.`);
	// A failed item is an open problem, not a closed record — closing the
	// goal with one still here would silently drop what the user found.
	const failed = state.todos.filter((t) => t.origin === "acceptance" && t.status === "voided");
	if (failed.length > 0) return err(`acceptance has ${failed.length} failed step(s) — fix them or re-judge them before closing.`);
	goal.status = "completed";
	goal.closedAt = new Date().toISOString();
	return ok;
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
		what: `criterion ${criterionN}'s human confirmation resolved in ${elapsedMs}ms — too fast to be a person, treated as invalid`,
		why: "the host may auto-resolve dialogs; timing probes for humanity — hollow confirmations don't count and are publicly logged",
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
		what: `criterion ${criterionN}'s nonce challenge got a wrong answer ("${typed.slice(0, 20)}") — looks like automation, not counted as human confirmation`,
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

/**
 * The write gate — user ruling: real work starts with a goal, a branch and
 * todos, enforced, not suggested. edit/write refuse when there is no active
 * goal, or when the goal has no steps yet. The user's /loop quick mode is
 * the only exemption, and it is theirs alone — the model cannot self-declare
 * smallness. Pure decision so the refusal text is unit-testable.
 */
export function decideWriteGate(state: LoopState, quickMode: boolean): string | null {
	if (quickMode) return null;
	const goal = state.goal;
	if (!goal || goal.status !== "active") {
		return (
			"✋ blocked: no active goal — real work starts with a goal, not with edits. " +
			"Create one (create_goal → activate_goal → add_todos), or ask the user whether this is small enough for /loop quick."
		);
	}
	const hasSteps = state.todos.some((t) => t.goalId === goal.id && t.status !== "voided");
	if (!hasSteps) {
		return "✋ blocked: the active goal has no steps yet — break it down with add_todos before touching files.";
	}
	return null;
}
