/**
 * interruption-return.ts — cheap reorientation, never forced. The goal
 * contract is already re-anchored every turn via sections, so drift
 * protection exists by default. What this adds is one explicit nudge in
 * exactly one situation: a user turn ended with the model producing NO
 * tool calls at all (pure chat), while a step sits in_progress — the
 * classic shape of "user interrupted, model never came back". One nudge,
 * once per interruption, then silence: deviation must be explicit, but we
 * never push the model around.
 */

import type { Runtime } from "./runtime.ts";

export function registerInterruptionReturn(rt: Runtime) {
	rt.pi.on("before_agent_start", async (event) => {
		if ((event as { messageType?: string }).messageType !== "user") return undefined;
		const goal = rt.state?.goal;
		if (!goal || goal.status !== "active") return undefined;
		if (!rt.state.todos.some((t) => t.status === "in_progress")) return undefined;
		rt.awaitingReturn = true;
		return undefined;
	});

	rt.pi.on("turn_end", async (event) => {
		if (!rt.awaitingReturn) return undefined;
		rt.awaitingReturn = false;
		// If the model used any tool this turn, it's still working — no nudge.
		if ((event as { toolResults?: unknown[] }).toolResults?.length) return undefined;
		const current = rt.state.todos.find((t) => t.status === "in_progress");
		if (!current) return undefined;
		return {
			entries: [
				...((event as { entries?: unknown[] }).entries ?? []),
				{
					type: "custom_message" as const,
					customType: "loop-coding-return",
					content:
						`[loop-coding reminder] step #${current.id} "${current.text}" is still in progress. ` +
						`If the user's interruption is handled, return to this step; ` +
						`if the user clearly redirected you, settle the goal first (complete, abandon, or amend), then start the new work.`,
					display: false,
				},
			],
		} as never;
	});
}
