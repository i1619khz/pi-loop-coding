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
import { decideSettleNudge } from "./state/store.ts";

/** How many actions may pass without a word before the gate asks for one. */
export const DEFAULT_REPORT_GAP = 8;

/** Pure: is it time to demand a word? Exported for tests. */
export function shouldReport(actionSeq: number, lastReportSeq: number, gap: number = DEFAULT_REPORT_GAP): boolean {
	return actionSeq - lastReportSeq >= gap;
}

export function registerGates(rt: Runtime) {
	// Memo collection — words the assistant actually used, gathered as
	// messages complete. Feeds the dynamic prompt warning; cheap because
	// it scans only new speech, not history.
	rt.pi.on("message_end", async (event) => {
		const msg = event.message as { role?: string; content?: unknown };
		if (msg?.role !== "assistant") return undefined;
		const speech = collectAssistantSpeech([msg]);
		if (speech) {
			// The model spoke — that is the periodic report. Reset the counter.
			rt.lastReportSeq = rt.state.actionSeq;
		}
		if (!speech) return undefined;
		for (const hit of scanJargon(speech)) rt.jargonMemo.add(hit.word);
		return undefined;
	});

	// Periodic report gate: silence while working is the old failure mode.
	// After REPORT_GAP actions without a word, the next tool call is blocked
	// once and the model is asked to say what it is doing. A reminder, not a
	// wall — the counter resets, so the call after the reminder goes through.
	rt.pi.on("tool_call", async (event) => {
		if (event.toolName === "loop") return undefined;
		if (!shouldReport(rt.state.actionSeq, rt.lastReportSeq, rt.state.reportGap)) return undefined;
		const gap = rt.state.actionSeq - rt.lastReportSeq;
		rt.lastReportSeq = rt.state.actionSeq;
		rt.state.stats.reportGateFires++;
		return {
			block: true,
			reason: `你已经连续做了 ${gap} 个动作没说话。先说一句：在做什么、做到哪了、有没有卡住。说完再继续。`,
		};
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
			const signature = `jargon:${hits
				.map((h) => h.word)
				.sort()
				.join(",")}`;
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
