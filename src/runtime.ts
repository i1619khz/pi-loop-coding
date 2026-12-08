/**
 * runtime.ts — the shared mutable runtime every module wires into.
 * Owns the loop state, the persistence channel, and the small counters
 * the event handlers share. Nothing here decides policy — it is the
 * well everyone draws from; policy lives in the modules.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replayFromBranch, STATE_ENTRY_TYPE } from "./state/replay.ts";
import { EMPTY_STATE, type LoopState } from "./state/types.ts";
import { initialSettleNudge } from "./state/store.ts";
import type { GitExec } from "./state/git.ts";

export interface Runtime {
	readonly pi: ExtensionAPI;
	/** The live ledger — replaced wholesale by reconstruct(), never patched. */
	state: LoopState;
	/** Lazily copied EMPTY_STATE in --no-session mode until first reconstruct. */
	reconstruct(ctx: ExtensionContext): void;
	/** Persist the state into the branch-aware entry chain. */
	persist(): void;
	/** Minimal git runner over pi.exec — never shell. */
	gitExec: GitExec;
	/** Latest intent declarations per tool — drift signal source (doc 02). */
	recentIntents: { tool: string; intent: string; at: number }[];
	/** Words the assistant actually used, collected at message_end. */
	jargonMemo: Set<string>;
	jargonHitTotal: number;
	jargonNudges: ReturnType<typeof initialSettleNudge>;
	/** Compaction stash — machine-spliced facts awaiting the next run. */
	pendingVerbatimBlock: string | undefined;
	/** Quick mode — user-typed /loop quick: small work may proceed without a
	 * goal. The user turns it on AND off; the model never touches it. Visible
	 * in the widget while on, because an invisible exemption is a hole. */
	quickMode: boolean;
	/** actionSeq when the assistant last said something — the periodic report gate. */
	lastReportSeq: number;
	/** Widget updater — wired by index.ts after widget.ts loads. */
	updateWidget(ctx: ExtensionContext): void;
}

export function createRuntime(pi: ExtensionAPI): Runtime {
	const rt: Runtime = {
		pi,
		state: { ...EMPTY_STATE, todos: [], evidence: [] },
		recentIntents: [],
		jargonMemo: new Set(),
		jargonHitTotal: 0,
		jargonNudges: initialSettleNudge(),
		pendingVerbatimBlock: undefined,
		quickMode: false,
		lastReportSeq: 0,
		gitExec: async (cmd, args, cwd) => {
			const r = await pi.exec(cmd, args, { cwd, timeout: 30_000 });
			return { code: r.code, stdout: r.stdout, stderr: r.stderr };
		},
		persist() {
			pi.appendEntry(STATE_ENTRY_TYPE, rt.state);
		},
		reconstruct(ctx) {
			rt.state = replayFromBranch(ctx);
			rt.updateWidget(ctx);
		},
		// Placeholder — index.ts replaces it with the real renderer once
		// widget.ts is in place. Never called before session events fire.
		updateWidget() {},
	};
	return rt;
}
