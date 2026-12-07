/**
 * judge.ts — the interactive acceptance checklist. Rendering and applying
 * a selection are pure functions; the TUI component in index.ts only wires
 * keys to them, so the layout and the verdict logic stay testable.
 */

import { truncateToWidth } from "@earendil-works/pi-tui";
import { applyUserVerdict } from "./state/store.ts";
import type { LoopState } from "./state/types.ts";

export interface JudgeItem {
	id: number;
	text: string;
	/** A failed item can be re-judged as passed; the reason rides along. */
	failed?: boolean;
	reason?: string;
}

export interface JudgeTheme {
	fg(color: string, text: string): string;
}

/** The acceptance items the checklist offers, per mode. */
export function judgeItems(state: LoopState, kind: "pass" | "fail" = "pass"): JudgeItem[] {
	return state.todos
		.filter((t) => {
			if (t.origin !== "acceptance") return false;
			if (t.status === "pending" || t.status === "in_progress") return true;
			// A failed item can be re-judged as passed — that is how the user
			// overrules a mistaken fail. Fail mode doesn't re-target failures.
			return kind === "pass" && t.status === "voided";
		})
		.map((t) => ({
			id: t.id,
			text: t.text,
			...(t.status === "voided" ? { failed: true, reason: t.voidReason ?? "" } : {}),
		}));
}

/**
 * One frame of the checklist: cursor, checkboxes, and the key legend.
 * Pure so the layout can be asserted without a terminal.
 */
export function composeJudgeLines(
	items: JudgeItem[],
	cursor: number,
	selected: Set<number>,
	theme: JudgeTheme,
	width: number,
	kind: "pass" | "fail" = "pass",
): string[] {
	const verb = kind === "pass" ? "通过" : "打回";
	const lines: string[] = [theme.fg("accent", `验收清单:空格勾选${verb},回车提交,Esc 取消`)];
	if (items.length === 0) {
		lines.push(theme.fg("muted", "  (没有待判定的验收项)"));
	}
	items.forEach((item, i) => {
		const pointer = i === cursor ? "> " : "  ";
		const box = selected.has(item.id) ? "[x]" : "[ ]";
		const label = item.failed ? `❌ #${item.id} ${item.text} —— ${item.reason ?? ""}` : `#${item.id} ${item.text}`;
		const text = `${pointer}${box} ${label}`;
		lines.push(i === cursor ? theme.fg("warning", text) : text);
	});
	return lines.map((line) => truncateToWidth(line, width));
}

/** Apply the checked items as the chosen verdict. Unchecked items stay pending. */
export function applyJudgeSelection(
	state: LoopState,
	ids: number[],
	verdict: "pass" | "fail" = "pass",
	reason?: string,
): { done: number[]; missed: { id: number; error: string }[] } {
	const done: number[] = [];
	const missed: { id: number; error: string }[] = [];
	for (const id of ids) {
		const r = applyUserVerdict(state, id, verdict, reason);
		if (r.ok) done.push(id);
		else missed.push({ id, error: r.ok ? "" : r.error });
	}
	return { done, missed };
}
