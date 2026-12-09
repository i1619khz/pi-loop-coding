/**
 * pi-loop-coding — core data model (ORIGINAL, policy layer).
 *
 * The hierarchy: goal -> todos -> evidence. See docs/design/04, 05.
 * No orphan todos: every todo belongs to the active goal.
 */

/** Verification method tags — every acceptance criterion MUST carry one. */
export type CriterionKind = "machine" | "review" | "human";

export interface Criterion {
	/** 1-based index within the goal, stable across amendments. */
	n: number;
	kind: CriterionKind;
	/** Natural-language criterion text, as the user understands it. */
	text: string;
	/**
	 * For machine criteria: the named test case or output substring that
	 * verify output must contain (in addition to exit 0). Optional.
	 */
	proof?: string;
}

export interface CriterionAmendment {
	at: number; // mutationSeq at time of amendment
	ts: string; // ISO timestamp
	what: string; // what changed
	why: string; // mandatory explicit reason
	/**
	 * True when the amendment weakens verification strength — e.g. a
	 * review/human criterion becoming machine, or a criterion disappearing.
	 * Downgrades are legal (reality intrudes) but must be shouted, never
	 * quiet: reconciliation and close reports must surface them.
	 */
	downgrade?: boolean;
}

export type GoalStatus = "draft" | "active" | "completed" | "abandoned";

/**
 * Two kinds of goal, two owners. A development goal is closed by the model
 * on code evidence. An acceptance goal is closed by the user, one verdict
 * at a time — its todos are things only a person can try.
 */
export type GoalKind = "development" | "acceptance";

export interface Goal {
	id: number;
	kind: GoalKind;
	title: string;
	/** Restated requirement — what the user actually asked, in their words. */
	requirement: string;
	criteria: Criterion[];
	/** Frozen at activation; later changes are amendments (logged). */
	criteriaFrozen: boolean;
	amendments: CriterionAmendment[];
	/** Resolved verify command for machine criteria, e.g. ["npm","test"]. */
	verifyCommand?: string[];
	/** Branch mode: one goal one branch, PR-style review. Off = lightweight flow. */
	branchMode?: boolean;
	/** The branch this goal works on, e.g. loop/4-add-export. */
	branchName?: string;
	/** The base branch the goal diverged from (for PR-style diff review). */
	baseBranch?: string;
	status: GoalStatus;
	createdAt: string;
	activatedAt?: string;
	closedAt?: string;
	/** Mandatory when status === "abandoned". */
	abandonReason?: string;
}

/**
 * Todo step states — five symbols mirroring the file projection:
 *   [ ] pending  [>] in_progress  [x] completed  [~] voided  [+] rework
 * Rework is not a status but an origin flag: a rework item is a pending/
 * in_progress/completed item that was appended after a verify/review failure.
 */
export type TodoStatus = "pending" | "in_progress" | "completed" | "voided" | "cancelled";

/** Where a todo came from: a development step or a user acceptance item. */
export type TodoOrigin = "development" | "acceptance";

export interface Todo {
	id: number;
	goalId: number;
	/** Development steps and acceptance items share one list; the origin says which. */
	origin?: TodoOrigin;
	text: string;
	status: TodoStatus;
	/** True if appended as rework (verify failure / review rejection). */
	rework: boolean;
	/** Mandatory when status === "voided" — explicitness in the ledger. */
	voidReason?: string;
	/** Ids of todos that must be completed before this one may start. */
	blockedBy?: number[];
	/** Present-continuous label shown while in_progress (from rpiv-todo). */
	activeForm?: string;
	description?: string;
	createdAt: string;
	/** actionSeq when this step was started — a backfilled start can't complete. */
	startedActionSeq?: number;
	completedAt?: string;
}

/** One executed verification — produced by pi.exec, never by the model. */
export interface VerifyEvidence {
	id: number;
	goalId: number;
	command: string[];
	exitCode: number;
	/** Tail of combined output, trimmed. */
	outputTail: string;
	/**
	 * Named-proof hits judged at capture time against the FULL output.
	 * The tail window is too small once the suite grows — proofs scroll out
	 * while their tests genuinely ran, and post-hoc tail-scanning then
	 * convicts innocent runs (happened live at 78 tests). The hit verdict is
	 * a machine judgment frozen into the evidence itself, not a later guess.
	 */
	proofHits?: Record<number, boolean>;
	/** mutationSeq at execution time — freshness anchor. */
	mutationSeq: number;
	/** HEAD commit hash at execution time (branch mode) — what exactly was verified. */
	gitHead?: string;
	at: string;
	truncated: boolean;
	killed: boolean;
}

/** Result of one isolated review pass — produced by the reviewer subprocess. */
export interface ReviewVerdict {
	goalId: number;
	/** mutationSeq at review time — stale after any further edit. */
	mutationSeq: number;
	at: string;
	passed: boolean;
	perCriterion: { n: number; verdict: "pass" | "fail"; note: string }[];
	/** Reviewer output tail for the record. */
	rawTail: string;
	/** True if the review could not be parsed — counts as not passed. */
	unreliable: boolean;
}

export type Phase =
	| "intake" // clarifying, drafting the goal
	| "explore" // read-only reconnaissance
	| "plan" // decomposing into todos
	| "implement" // editing allowed
	| "verify" // running verification
	| "review" // isolated review (subprocess)
	| "done";

export interface LoopState {
	/** Monotonic counter — incremented on every edit/write tool call. */
	mutationSeq: number;
	/** Monotonic counter — incremented on every non-loop tool result. */
	actionSeq: number;
	phase: Phase;
	/** The development goal — at most one open at a time (single active goal rule). */
	goal?: Goal;
	/** The user's inbox: acceptance steps waiting for verdicts. Never blocks development. */
	acceptance?: Goal;
	todos: Todo[];
	evidence: VerifyEvidence[];
	nextGoalId: number;
	nextTodoId: number;
	nextEvidenceId: number;
	/** Count of consecutive verify failures with the same signature. */
	circuitFailures: number;
	lastFailureSignature?: string;
	/** Latest review verdict, if any. */
	review?: ReviewVerdict;
	/** The mechanism's own scoreboard: how often each gate actually fired. */
	stats: { reportGateFires: number; writeGateRefusals: number };
	/** Actions allowed between spoken reports — big tasks need a wider gap. */
	reportGap: number;
	/** Explore mode: the user opened a discussion, no goal may be created yet. */
	exploring?: { topic: string; startedAt: string };
}

export const EMPTY_STATE: LoopState = {
	mutationSeq: 0,
	actionSeq: 0,
	phase: "intake",
	todos: [],
	evidence: [],
	nextGoalId: 1,
	nextTodoId: 1,
	nextEvidenceId: 1,
	circuitFailures: 0,
	stats: { reportGateFires: 0, writeGateRefusals: 0 },
	reportGap: 8,
};

/** A verify evidence is fresh iff no mutation happened after it. */
export function isEvidenceFresh(ev: VerifyEvidence, state: LoopState): boolean {
	return ev.mutationSeq === state.mutationSeq && ev.exitCode === 0;
}

/** Trivial failure signature for circuit-breaking (normalized output tail). */
export function failureSignature(outputTail: string): string {
	return outputTail
		.replace(/\d+(\.\d+)?\s*(ms|s|bytes|B)\b/g, "N") // strip volatile numbers
		.replace(/at\s+[^\n]+/g, "") // strip stack frame locations
		.trim()
		.slice(0, 500);
}
