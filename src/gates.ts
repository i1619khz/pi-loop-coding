/**
 * gates.ts — the settle-boundary gates: the speech gate (jargon bounces the
 * turn back for a restatement) and the acceptance gate (no clocking out
 * with an unreconciled ledger), plus the no-goal drift nudge and the
 * memo collection that feeds dynamic prompt warnings.
 *
 * Escape-hatch discipline everywhere: at most two nudges per distinct
 * signature, then silence — nagging is noise, and noise trains ignoring.
 * And the gate's reach ends where the model's agency ends: blockers that
 * only the user can resolve never nudge (user-ranked principle: pressure
 * produces shortcuts, not quality).
 */

import type { Runtime } from "./runtime.ts";
import { collectAssistantSpeech, composeJargonNudge, jargonLedgerDetails, scanJargon } from "./speech/lint.ts";
import { decideNoGoalNudge, decideSettleNudge, reconcileGoal, splitBlockersByOwner } from "./state/store.ts";

export function registerGates(rt: Runtime) {
	// Memo collection — words the assistant actually used, gathered as
	// messages complete. Feeds the dynamic prompt warning; cheap because
	// it scans only new speech, not history.
	rt.pi.on("agent_start", async () => {
		rt.nudgesThisRun = 0;
	});

	rt.pi.on("message_end", async (event) => {
		const msg = event.message as { role?: string; content?: unknown };
		if (msg?.role !== "assistant") return undefined;
		const speech = collectAssistantSpeech([msg]);
		if (!speech) return undefined;
		for (const hit of scanJargon(speech)) rt.jargonMemo.add(hit.word);
		return undefined;
	});

	rt.pi.on("agent_before_settle", async (event) => {
		// Case 0: plain-speech gate. What the assistant just said is scanned;
		// jargon bounces the turn back for a restatement. Same discipline as
		// the goal gate: at most twice per distinct offense, then silence.
		// The original words stay in the transcript (they were already
		// streamed); the correction follows, and the count lands in the ledger.
		const speech = collectAssistantSpeech((event.context?.contextMessages ?? []) as Array<{ role?: string; content?: unknown }>);
		const hits = speech ? scanJargon(speech) : [];
		if (hits.length > 0) {
			rt.jargonHitTotal += hits.length;
			const signature = `jargon:${hits.map((h) => h.word).sort().join(",")}`;
			const decision = decideSettleNudge(rt.jargonNudges, signature);
			rt.jargonNudges = decision.next;
			if (decision.fire) {
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "loop-coding-speech-gate",
							content: `[loop-coding] ${composeJargonNudge(hits)}`,
							display: false,
							details: jargonLedgerDetails(hits, rt.jargonHitTotal),
						},
					],
					continue: true,
				};
			}
		}

		const goal = rt.state?.goal;

		// Case 1: active goal that hasn't been reconciled closed.
		if (goal?.status === "active") {
			const report = reconcileGoal(rt.state, { humanConfirmed: [] });
			// The gate's reach ends where my agency ends: blockers that only
			// the user can resolve (human confirmation) don't block settling.
			// Nagging about them pressures me into shortcuts and can't hurry
			// the user — the ledger keeps them visible regardless.
			const { mine, users } = splitBlockersByOwner(report.blockers);
			if (!report.canClose && mine.length > 0) {
				const signature = mine.join("|");
				const decision = decideSettleNudge(rt.settleNudges, signature);
				rt.settleNudges = decision.next;
				if (!decision.fire) return undefined; // said twice already — user owns the clock now
				const blockersText = mine.map((b) => `- ${b}`).join("\n") +
					(users.length ? `\n(also waiting on you, no rush — not blocking):\n${users.map((b) => `- ${b}`).join("\n")}` : "");
				const content =
					decision.count === 1
						? `[loop-coding] Can't finish yet: goal "${goal.title}" isn't fully accepted:\n` +
							blockersText +
							`\nYou have exactly three options:\n` +
							`1. Finish what's missing: run verify, then reconcile, then close_goal;\n` +
							`2. Abandon the goal: abandon_goal with a written reason — quitting is allowed, quietly dropping it is not;\n` +
							`3. Tell the user what you're stuck on and let them decide.`
						: `[loop-coding] Last reminder: goal "${goal.title}" still isn't accepted, same blockers:\n` +
							blockersText +
							`\nI'm done pushing — a third identical nudge is just noise. The goal stays open from here,` +
							` you decide when to resolve it; the ledger survives across sessions, so you can pick it up any time.` +
							` If the blockers change I'll speak up again.`;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "loop-coding-settle-gate",
							content,
							display: false,
						},
					],
					continue: true,
				};
			}
			return undefined;
		}

		// Case 2: mutations happened but no goal was ever created — the model
		// did unstructured work entirely outside the loop. Session-scoped,
		// escalating, never verbatim-repeating (habituation: identical text
		// the second time is noise, and noise trains ignoring).
		const decision = decideNoGoalNudge({
			hasGoal: !!goal,
			mutationSeq: rt.state.mutationSeq,
			nudgeCount: rt.noGoalNudgeCount,
		});
		if (decision.fire) {
			rt.noGoalNudgeCount = decision.count;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message" as const,
						customType: "loop-coding-settle-gate",
						content: decision.text,
						display: false,
					},
				],
				continue: false as const,
			};
		}
		return undefined;
	});
}
