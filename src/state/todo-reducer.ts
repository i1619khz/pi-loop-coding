/**
 * Adapted from @juicesharp/rpiv-todo (MIT) — packages/rpiv-todo/state/state-reducer.ts
 * Upstream version 2.16.0, adapted 2026-12-03.
 *
 * Machinery copied: the Op tagged union + pure (state, action) → result
 * reducer shape, batch-create validation (sibling self-reference rejection,
 * dangling/deleted dependency rejection), no-op detection discipline.
 *
 * Policy REPLACED wholesale (ours, not theirs):
 *  - statuses are ours: pending/in_progress/completed/voided — no "deleted"
 *    tombstone; voided is a PUBLIC act with a mandatory reason, not a soft delete;
 *  - transitions are one-way forward: pending → in_progress → completed, and
 *    anything may be voided exactly once. completed never reopens;
 *  - start requires every blockedBy dependency completed (theirs has no
 *    blocking semantics at all — the graph there is decorative, here it bites);
 *  - todos carry goalId/rework/voidReason — the rpiv Task model is flat.
 */

import { detectCycle } from "./task-graph.ts";
import type { Todo, TodoOrigin, TodoStatus } from "./types.ts";

// ---------------------------------------------------------------------------
// Transition table — OUR discipline, not rpiv's (theirs allows regression
// in_progress → pending and skipping pending → completed; we do not).
// ---------------------------------------------------------------------------

export const VALID_TRANSITIONS: Record<TodoStatus, ReadonlySet<TodoStatus>> = {
	pending: new Set(["in_progress", "voided"]),
	in_progress: new Set(["completed", "voided"]),
	completed: new Set(),
	voided: new Set(),
	// Cancelled is terminal: the requirement is gone, nothing transitions out.
	cancelled: new Set(),
};

export function isTransitionValid(from: TodoStatus, to: TodoStatus): boolean {
	if (from === to) return true;
	return VALID_TRANSITIONS[from].has(to);
}

// ---------------------------------------------------------------------------
// Op tagged union — every mutation action must decide here whether it
// persists (compiler-enforced exhaustive, the discipline worth copying).
// ---------------------------------------------------------------------------

export type TodoOp =
	| { kind: "add"; taskIds: number[] }
	| { kind: "start"; id: number }
	| { kind: "complete"; id: number }
	| { kind: "void"; id: number; reason: string }
	| { kind: "error"; message: string };

export interface TodoMutationResult {
	todos: Todo[];
	op: TodoOp;
}

/** True when the op changed the todos — reads/errors do not persist. */
export function todoOpChangesState(op: TodoOp): boolean {
	switch (op.kind) {
		case "add":
		case "start":
		case "complete":
		case "void":
			return true;
		case "error":
			return false;
	}
}

function errorResult(todos: Todo[], message: string): TodoMutationResult {
	return { todos, op: { kind: "error", message } };
}

// ---------------------------------------------------------------------------
// Input shapes
// ---------------------------------------------------------------------------

export interface AddTodoItem {
	text: string;
	origin?: TodoOrigin;
	activeForm?: string;
	description?: string;
	blockedBy?: number[];
	rework?: boolean;
}

export type TodoAction = "add" | "start" | "complete" | "void";

export interface TodoMutationParams {
	/** add: single text or batch items */
	items?: AddTodoItem[];
	goalId?: number;
	now?: string;
	/** start/complete/void target */
	id?: number;
	/** void: mandatory reason */
	why?: string;
}

// ---------------------------------------------------------------------------
// Validation helpers (copied validation STYLE: structural first, then
// state-aware; error messages name exactly what is wrong)
// ---------------------------------------------------------------------------

/**
 * Dependency validation — OUR policy divergence from rpiv, deliberate:
 * they reject ALL intra-batch blockedBy ("create the prerequisite first");
 * we allow depending on items EARLIER in the same batch. A plan is
 * naturally a chain, and since batch ids are pre-computed in order,
 * backward-only references make cycles structurally impossible.
 * Forward references and mutual references stay rejected.
 */
function validateDeps(todos: Todo[], blockedBy: number[] | undefined, batchIds: readonly number[], ownIndex: number): string | undefined {
	if (!blockedBy?.length) return undefined;
	for (const dep of blockedBy) {
		const batchPos = batchIds.indexOf(dep);
		if (batchPos !== -1) {
			if (batchPos >= ownIndex) {
				return `blockedBy: #${dep} 在本批次里但排在你后面(或就是你自己)——只能依赖本批次中排在前面或已存在的步骤`;
			}
			continue; // backward intra-batch dependency: legal, acyclic by construction
		}
		const depTask = todos.find((t) => t.id === dep);
		if (!depTask) return `blockedBy: #${dep} 不存在`;
		if (depTask.status === "voided") return `blockedBy: #${dep} is voided — can't be a prerequisite`;
	}
	return undefined;
}

// ---------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------

export function applyTodoMutation(todos: Todo[], action: TodoAction, params: TodoMutationParams): TodoMutationResult {
	switch (action) {
		case "add": {
			const items = params.items ?? [];
			if (!items.length) return errorResult(todos, "add 需要非空的 items。");
			for (let i = 0; i < items.length; i++) {
				if (!items[i].text?.trim()) return errorResult(todos, `items[${i}] 缺 text。`);
			}
			// Ids are assigned by the caller via nextId — the reducer works on
			// the todos slice only, so ids arrive pre-computed in items? No:
			// cleaner to let the reducer own id assignment from a base.
			const base = params.goalId;
			if (base === undefined) return errorResult(todos, "add 需要 goalId——todo 不许当孤儿。");
			const nextIds = items.map((_, i) => maxId(todos) + 1 + i);
			for (let i = 0; i < items.length; i++) {
				const depError = validateDeps(todos, items[i].blockedBy, nextIds, i);
				if (depError) return errorResult(todos, depError);
			}
			// Cross-item cycles are impossible within a batch (siblings rejected
			// above), but new items may close a cycle THROUGH existing tasks.
			const created: Todo[] = items.map((item, i) => ({
				id: nextIds[i],
				goalId: base,
				origin: item.origin ?? "development",
				text: item.text.trim(),
				status: "pending" as const,
				rework: item.rework === true,
				...(item.activeForm ? { activeForm: item.activeForm } : {}),
				...(item.description ? { description: item.description } : {}),
				...(item.blockedBy?.length ? { blockedBy: [...item.blockedBy] } : {}),
				createdAt: params.now ?? new Date().toISOString(),
			}));
			for (const c of created) {
				if (c.blockedBy?.length && detectCycle([...todos, ...created], c.id, [])) {
					return errorResult(todos, `blockedBy 会造成循环依赖`);
				}
			}
			return { todos: [...todos, ...created], op: { kind: "add", taskIds: nextIds } };
		}

		case "start": {
			const t = findTodo(todos, params.id);
			if (typeof t === "string") return errorResult(todos, t);
			if (!isTransitionValid(t.status, "in_progress")) {
				return errorResult(
					todos,
					t.status === "completed"
						? `todo #${t.id} 已完成——完成是单向的,不可复活。返工请追加新步骤。`
						: `todo #${t.id} 状态是 ${t.status},只有 pending 可以开始。`,
				);
			}
			// Dependency blocking: the graph bites here, nowhere else.
			const blockers = (t.blockedBy ?? [])
				.map((dep) => todos.find((x) => x.id === dep))
				.filter((x): x is Todo => !!x && x.status !== "completed");
			if (blockers.length) {
				return errorResult(
					todos,
					`todo #${t.id} is blocked by prerequisite steps: ${blockers.map((b) => `#${b.id}(${b.status})`).join(", ")} not done yet. Do the prerequisites first, or void_todo this step (reason required).`,
				);
			}
			if (todos.some((x) => x.goalId === t.goalId && x.status === "in_progress")) {
				return errorResult(todos, "a step is already in progress — one at a time; complete or void it before starting the next.");
			}
			return { todos: replaceTodo(todos, { ...t, status: "in_progress" }), op: { kind: "start", id: t.id } };
		}

		case "complete": {
			const t = findTodo(todos, params.id);
			if (typeof t === "string") return errorResult(todos, t);
			if (!isTransitionValid(t.status, "completed")) {
				return errorResult(todos, `todo #${t.id} 状态是 ${t.status},只有进行中可以完成。`);
			}
			return {
				todos: replaceTodo(todos, { ...t, status: "completed", completedAt: params.now ?? new Date().toISOString() }),
				op: { kind: "complete", id: t.id },
			};
		}

		case "void": {
			const t = findTodo(todos, params.id);
			if (typeof t === "string") return errorResult(todos, t);
			if (!params.why?.trim()) {
				return errorResult(todos, "作废必须写原因(why)——放弃是允许的,不声不响地消失才是不允许的。");
			}
			if (!isTransitionValid(t.status, "voided")) {
				return errorResult(todos, `todo #${t.id} 状态是 ${t.status},不能作废。`);
			}
			return {
				todos: replaceTodo(todos, { ...t, status: "voided", voidReason: params.why.trim() }),
				op: { kind: "void", id: t.id, reason: params.why.trim() },
			};
		}
	}
}

function maxId(todos: Todo[]): number {
	return todos.reduce((m, t) => Math.max(m, t.id), 0);
}

function findTodo(todos: Todo[], id: number | undefined): Todo | string {
	if (id === undefined) return "需要 id。";
	const t = todos.find((x) => x.id === id);
	if (!t) return `todo #${id} 不存在。`;
	return t;
}

function replaceTodo(todos: Todo[], updated: Todo): Todo[] {
	return todos.map((t) => (t.id === updated.id ? updated : t));
}
