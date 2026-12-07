/**
 * compact-guard.ts — machine-spliced compaction protection, not
 * model-instructed. Verified in pi source: SessionBeforeCompactResult has
 * only `cancel` and `compaction` — there is NO channel to modify summarizer
 * instructions. So instead of asking the model to preserve things
 * (pleading), we let pi summarize however it likes, then splice the
 * must-survive-verbatim facts back in ourselves (mechanism). Facts the
 * model can't be trusted to keep precise: criteria wording, void reasons,
 * verify outcomes.
 */

import type { Runtime } from "./runtime.ts";

export function registerCompactGuard(rt: Runtime) {
	rt.pi.on("session_before_compact", async (_event) => {
		const goal = rt.state?.goal;
		if (!goal || goal.status === "draft") return undefined; // nothing at stake
		const todos = rt.state.todos.filter((t) => t.goalId === goal.id);
		const ledgerLines = todos.map((t) => {
			const mark =
				t.status === "completed"
					? "done"
					: t.status === "in_progress"
						? "doing"
						: t.status === "voided"
							? `voided (reason: ${t.voidReason})`
							: "pending";
			return `#${t.id} ${t.text} —— ${mark}`;
		});
		const verifyLines = rt.state.evidence
			.filter((e) => e.goalId === goal.id)
			.map((e) => `verify #${e.id}: exit ${e.exitCode}${e.exitCode !== 0 ? `, failure output tail:${e.outputTail.slice(-300)}` : ""}`)
			.join("\n");
		const verbatimBlock = [
			"--- loop-coding ledger (machine-spliced facts preserved verbatim across compaction — not summary material, do not paraphrase) ---",
			`[goal] ${goal.title} (status: ${goal.status})`,
			`[restated requirement] ${goal.requirement}`,
			"[acceptance criteria, verbatim]",
			...goal.criteria.map((c) => `${c.n}. [${c.kind}] ${c.text}`),
			...(goal.amendments.length
				? [`[criteria amendments] ${goal.amendments.map((a) => `${a.what} (reason: ${a.why})`).join(";")}`]
				: []),
			"[step ledger]",
			...ledgerLines,
			verifyLines ? `[verify evidence]\n${verifyLines}` : "[verify evidence] none yet",
			`[internal counters] mutations=${rt.state.mutationSeq}`,
			"--- loop-coding ledger ends ---",
		].join("\n");

		rt.pendingVerbatimBlock = verbatimBlock;
		return undefined;
	});

	// Deliver the stash at the first run after compaction as a hidden context
	// message — the documented channel the model actually sees (plain custom
	// entries are state archives, not context). One-shot.
	rt.pi.on("before_agent_start", async (_event) => {
		if (!rt.pendingVerbatimBlock) return undefined;
		const block = rt.pendingVerbatimBlock;
		rt.pendingVerbatimBlock = undefined;
		return {
			message: {
				customType: "loop-coding-post-compact",
				content: `The context was just compacted. Below are ledger facts machine-preserved before compaction, verbatim, not summary-rewritten — treat as authoritative and continue from them:\n\n${block}`,
				display: false,
			},
		};
	});
}
