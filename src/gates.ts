/**
 * gates.ts — the speech gate only. Jargon in what the assistant just said
 * bounces the turn back for a restatement: a quality bar, not a chase.
 *
 * What is deliberately NOT here, by user ruling (repeated and final):
 * no acceptance chasing, no no-goal nagging, nothing that pokes the model
 * to hurry. Pressure demands a fast result, and a fast result invites
 * cutting corners — the nudge itself becomes the cause of sloppy work.
 * The scales stay (verify, reconcile, honest blockers in the report);
 * the poking is gone.
 */

import type { Runtime } from "./runtime.ts";
import { collectAssistantSpeech, composeJargonNudge, jargonLedgerDetails, scanJargon } from "./speech/lint.ts";
import { decideSettleNudge, initialSettleNudge } from "./state/store.ts";

export function registerGates(rt: Runtime) {
	// Memo collection — words the assistant actually used, gathered as
	// messages complete. Feeds the dynamic prompt warning; cheap because
	// it scans only new speech, not history.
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

		// Nothing else. No acceptance chase, no no-goal nag — the ledger and
		// reconcile tell the truth about what is unfinished; what the model
		// does about it is its own judgment, not something to be poked into.
		return undefined;
	});
}
