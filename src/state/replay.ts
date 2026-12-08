/**
 * ADAPTED from @juicesharp/rpiv-todo state/replay.ts (MIT License)
 * Source: https://github.com/juicesharp/rpiv-mono packages/rpiv-todo/state/replay.ts
 * Harvested 2026-12 for pi-loop-coding. Machinery layer (branch-aware replay);
 * the state shape and guards are adapted to LoopState.
 *
 * Design notes kept from upstream:
 * - custom entries are authoritative once present; toolResult snapshots are
 *   the fallback for sessions written before entries existed;
 * - whole snapshots failing validation are skipped (keep last valid one);
 * - state is copied on the way out so callers never alias branch data.
 */

import { EMPTY_STATE, type Goal, type GoalKind, type LoopState, type Todo, type TodoOrigin } from "./types.ts";

export const STATE_ENTRY_TYPE = "loop-coding-state";

const GOAL_STATUSES = new Set(["draft", "active", "completed", "abandoned"]);
const TODO_STATUSES = new Set(["pending", "in_progress", "completed", "voided"]);
const CRITERION_KINDS = new Set(["machine", "review", "human"]);
const PHASES = new Set(["intake", "explore", "plan", "implement", "verify", "review", "done"]);

const isString = (v: unknown): boolean => typeof v === "string";
const isInt = (v: unknown): boolean => Number.isSafeInteger(v);
const optional = (v: unknown, ok: (x: unknown) => boolean): boolean => v === undefined || ok(v);

function isCriterion(v: unknown): boolean {
	if (!v || typeof v !== "object") return false;
	const c = v as Record<string, unknown>;
	return isInt(c.n) && CRITERION_KINDS.has(c.kind as string) && isString(c.text) && optional(c.proof, isString);
}

function isGoal(v: unknown): boolean {
	if (!v || typeof v !== "object") return false;
	const g = v as Record<string, unknown>;
	return (
		isInt(g.id) &&
		optional(g.kind, (x) => x === "development" || x === "acceptance") &&
		isString(g.title) &&
		isString(g.requirement) &&
		Array.isArray(g.criteria) &&
		(g.criteria as unknown[]).every(isCriterion) &&
		typeof g.criteriaFrozen === "boolean" &&
		Array.isArray(g.amendments) &&
		GOAL_STATUSES.has(g.status as string) &&
		isString(g.createdAt)
	);
}

function isTodo(v: unknown): boolean {
	if (!v || typeof v !== "object") return false;
	const t = v as Record<string, unknown>;
	return (
		isInt(t.id) &&
		isInt(t.goalId) &&
		optional(t.origin, (x) => x === "development" || x === "acceptance") &&
		isString(t.text) &&
		optional(t.startedActionSeq, isInt) &&
		TODO_STATUSES.has(t.status as string) &&
		typeof t.rework === "boolean" &&
		isString(t.createdAt)
	);
}

function isEvidence(v: unknown): boolean {
	if (!v || typeof v !== "object") return false;
	const e = v as Record<string, unknown>;
	return (
		isInt(e.id) &&
		isInt(e.goalId) &&
		Array.isArray(e.command) &&
		isInt(e.exitCode) &&
		isString(e.outputTail) &&
		isInt(e.mutationSeq) &&
		isString(e.at)
	);
}

/** Defensive whole-snapshot validation: a corrupt snapshot is skipped entire. */
export function isLoopState(v: unknown): v is LoopState {
	if (!v || typeof v !== "object") return false;
	const s = v as Record<string, unknown>;
	return (
		isInt(s.mutationSeq) &&
		PHASES.has(s.phase as string) &&
		optional(s.goal, isGoal) &&
		optional(s.acceptance, isGoal) &&
		optional(s.actionSeq, isInt) &&
		Array.isArray(s.todos) &&
		(s.todos as unknown[]).every(isTodo) &&
		Array.isArray(s.evidence) &&
		(s.evidence as unknown[]).every(isEvidence) &&
		isInt(s.nextGoalId) &&
		isInt(s.nextTodoId) &&
		isInt(s.nextEvidenceId) &&
		isInt(s.circuitFailures)
	);
}

function copyGoal(g: Goal, fallback: GoalKind): Goal {
	return {
		...g,
		// Old sessions predate the kind field — infer it from the slot.
		kind: (g.kind as GoalKind | undefined) ?? fallback,
		criteria: g.criteria.map((c) => ({ ...c })),
		amendments: [...g.amendments],
	};
}

function inferOrigin(t: Todo, s: LoopState): TodoOrigin {
	if (t.origin === "acceptance" || t.origin === "development") return t.origin;
	if (s.acceptance?.id === t.goalId) return "acceptance";
	if (s.goal?.id === t.goalId) return "development";
	// Old sessions kept no origin: a voided item from a closed goal is the
	// one that must not be lost — treat it as an acceptance failure.
	return t.status === "voided" ? "acceptance" : "development";
}

function copyState(s: LoopState): LoopState {
	return {
		...s,
		actionSeq: s.actionSeq ?? 0,
		goal: s.goal ? copyGoal(s.goal, "development") : undefined,
		acceptance: s.acceptance ? copyGoal(s.acceptance, "acceptance") : undefined,
		todos: s.todos.map((t) => ({ ...t, origin: inferOrigin(t, s) })),
		evidence: s.evidence.map((e) => ({ ...e, command: [...e.command] })),
		// Old sessions predate the scoreboard — start both counters at zero.
		stats: { reportGateFires: s.stats?.reportGateFires ?? 0, writeGateRefusals: s.stats?.writeGateRefusals ?? 0 },
		reportGap: s.reportGap ?? 8,
	};
}

interface BranchEntry {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; toolName?: string; details?: unknown };
}

/**
 * Walk the current branch chronologically, last-write-wins.
 * Custom entries ("loop-coding-state") are authoritative once any exist;
 * toolResult details of the `loop` tool are the legacy fallback.
 */
export function replayFromBranch(ctx: { sessionManager: { getBranch(): Iterable<unknown> } }): LoopState {
	let fromEntries: LoopState | undefined;
	let fromToolResults: LoopState | undefined;
	for (const raw of ctx.sessionManager.getBranch()) {
		const e = raw as BranchEntry;
		if (e.type === "custom") {
			if (e.customType === STATE_ENTRY_TYPE && isLoopState(e.data)) fromEntries = copyState(e.data);
			continue;
		}
		if (e.type !== "message") continue;
		const msg = e.message;
		if (msg?.role !== "toolResult" || msg.toolName !== "loop") continue;
		if (!isLoopState(msg.details)) continue;
		fromToolResults = copyState(msg.details);
	}
	return fromEntries ?? fromToolResults ?? copyState(EMPTY_STATE);
}
