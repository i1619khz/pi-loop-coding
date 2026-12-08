/**
 * widget.ts — the visible ledger. Two ledgers now: the development goal
 * (the model's steps) and the acceptance inbox (the user's verdicts).
 * Machinery pattern after the plan-mode example (MIT); policy (what counts
 * as shown) is ours. Rendering is a pure function of state so tests can
 * assert what the user sees without a terminal.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { Runtime } from "./runtime.ts";
import type { LoopState } from "./state/types.ts";

export interface WidgetTheme {
	fg(color: string, text: string): string;
	strikethrough(text: string): string;
}

/**
 * What the widget shows, as plain lines. The acceptance section lists the
 * items still waiting for a verdict — that is the user's own to-do list, so
 * it must be visible without asking the model.
 */
export function composeWidgetLines(state: LoopState, theme: WidgetTheme, quickMode: boolean, width = 120): string[] {
	const left: string[] = [];
	const right: string[] = [];

	const goal = state.goal;
	if (goal && (goal.status === "active" || goal.status === "draft")) {
		left.push(theme.fg("accent", `🎯 ${goal.title}`) + theme.fg("muted", ` [${goal.status}]`));
		const steps = state.todos.filter((t) => t.goalId === goal.id && t.status !== "voided");
		for (const t of steps) {
			if (t.status === "completed") left.push(theme.fg("success", "✅ ") + theme.fg("muted", theme.strikethrough(t.text)));
			else if (t.status === "in_progress") left.push(theme.fg("warning", `▶ ${t.text}`));
			else left.push(`${theme.fg("muted", "☐ ")}${t.text}`);
		}
		// The latest step report, one line: what the model says it did, visible
		// without asking. The full report lives on the todo.
		const lastReport = [...steps].reverse().find((t) => t.report);
		if (lastReport?.report) {
			left.push(theme.fg("muted", `📝 #${lastReport.id} ${lastReport.report.did} · 证据:${lastReport.report.evidence}`));
		}
	}

	const acceptanceTodos = state.todos.filter((t) => t.origin === "acceptance");
	const failedAll = acceptanceTodos.filter((t) => t.status === "voided");
	const acc = state.acceptance;
	if (acc && acc.status === "active") {
		const items = acceptanceTodos.filter((t) => t.goalId === acc.id);
		const done = items.filter((t) => t.status === "completed").length;
		right.push(theme.fg("accent", `🧪 验收 ${done}/${items.length}${failedAll.length ? ` · 打回 ${failedAll.length}` : ""}`));
	} else if (failedAll.length > 0) {
		right.push(theme.fg("accent", `🧪 打回 ${failedAll.length} 条未处理`));
	}
	if (failedAll.length > 0) {
		// Failed items stay on screen with their reason, even from a closed
		// acceptance goal: they are open problems, not a closed record.
		for (const t of failedAll.slice(0, 4)) {
			right.push(theme.fg("warning", `❌ #${t.id} ${t.text} —— ${t.voidReason ?? ""}`));
		}
		if (failedAll.length > 4) right.push(theme.fg("muted", `…还有 ${failedAll.length - 4} 条打回,敲 /loop 看全部`));
	}
	if (acc && acc.status === "active") {
		const open = acceptanceTodos.filter((t) => t.goalId === acc.id && (t.status === "pending" || t.status === "in_progress"));
		const shown = open.slice(0, 6);
		for (const t of shown) right.push(`${theme.fg("muted", "☐ ")}#${t.id} ${t.text}`);
		if (open.length > shown.length) right.push(theme.fg("muted", `…还有 ${open.length - shown.length} 条,敲 /loop 看全部`));
	}

	if (quickMode) right.push(theme.fg("warning", "⚡ quick 模式开着"));
	// The shortcut is only useful if it can be found.
	right.push(theme.fg("muted", "⌨️ F5 继续 · /loop 看状态"));

	// Wide terminal: two columns — the model's ledger left, the user's inbox
	// right. Narrow: one column, everything clipped to the terminal width.
	if (width >= 100 && left.length > 0 && right.length > 0) {
		const leftWidth = Math.floor(width * 0.48);
		const rightWidth = Math.max(20, width - leftWidth - 2);
		const rows = Math.max(left.length, right.length);
		const out: string[] = [];
		for (let i = 0; i < rows; i++) {
			const l = truncateToWidth(left[i] ?? "", leftWidth, "…", true);
			const r = truncateToWidth(right[i] ?? "", rightWidth);
			out.push(`${l}  ${r}`);
		}
		return out;
	}
	return [...left, ...right].map((line) => truncateToWidth(line, width));
}

/** Status-bar summary — one counter per ledger. */
export function composeStatusText(state: LoopState): string | undefined {
	const parts: string[] = [];
	const goal = state.goal;
	if (goal && (goal.status === "active" || goal.status === "draft")) {
		const steps = state.todos.filter((t) => t.goalId === goal.id && t.status !== "voided");
		const done = steps.filter((t) => t.status === "completed").length;
		parts.push(`🎯 ${done}/${steps.length}`);
	}
	const acceptanceTodos = state.todos.filter((t) => t.origin === "acceptance");
	const failed = acceptanceTodos.filter((t) => t.status === "voided").length;
	const acc = state.acceptance;
	if (acc && acc.status === "active") {
		const items = acceptanceTodos.filter((t) => t.goalId === acc.id);
		const done = items.filter((t) => t.status === "completed").length;
		parts.push(`🧪 ${done}/${items.length}${failed ? ` · ❌${failed}` : ""}`);
	} else if (failed > 0) {
		parts.push(`🧪 ❌${failed}`);
	}
	return parts.length ? parts.join("  ") : undefined;
}

/**
 * The text `/loop` shows: both ledgers, every acceptance item spelled out.
 * The widget truncates; this is the place to see everything.
 */
export function composeLoopStatusText(state: LoopState): string {
	const lines: string[] = [];
	const goal = state.goal;
	if (!goal) {
		lines.push("没有开发目标。让模型 create_goal 开始。");
	} else {
		lines.push(`goal #${goal.id}「${goal.title}」[${goal.status}] phase=${state.phase}`);
		for (const t of state.todos.filter((t) => t.goalId === goal.id)) {
			const mark = t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐";
			lines.push(`  ${mark} #${t.id} ${t.text}${t.voidReason ? ` (作废:${t.voidReason})` : ""}`);
		}
		lines.push(`修改次数=${state.mutationSeq} 验证记录数=${state.evidence.length}`);
	}
	const acc = state.acceptance;
	const acceptanceTodos = state.todos.filter((t) => t.origin === "acceptance");
	if (acc) {
		lines.push("", `🧪 验收目标 #${acc.id} [${acc.status}]`);
		const items = acceptanceTodos.filter((t) => t.goalId === acc.id);
		if (items.length === 0) lines.push("  (没有验收项)");
		for (const t of items) {
			const mark = t.status === "completed" ? "✅" : t.status === "voided" ? "❌" : "☐";
			lines.push(`  ${mark} #${t.id} ${t.text}${t.voidReason ? ` (打回:${t.voidReason})` : ""}`);
		}
	}
	const legacyFailed = acceptanceTodos.filter((t) => t.status === "voided" && (!acc || t.goalId !== acc.id));
	if (legacyFailed.length > 0) {
		lines.push("", `🧪 历史打回项 ${legacyFailed.length} 条`);
		for (const t of legacyFailed) lines.push(`  ❌ #${t.id} ${t.text} (打回:${t.voidReason})`);
	}
	return lines.join("\n");
}

export function updateWidget(rt: Runtime, ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	// A component, not a string array: only render(width) knows the terminal
	// width, and the two-column layout depends on it. The cache dies with the
	// component — every state change calls updateWidget again.
	ctx.ui.setWidget("loop-coding", (_tui, theme) => {
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		return {
			render(width: number): string[] {
				if (cachedLines && cachedWidth === width) return cachedLines;
				cachedWidth = width;
				cachedLines = composeWidgetLines(rt.state, theme as unknown as WidgetTheme, rt.quickMode, width);
				return cachedLines;
			},
			invalidate() {
				cachedWidth = undefined;
				cachedLines = undefined;
			},
		};
	});
	ctx.ui.setStatus("loop-coding", composeStatusText(rt.state));
}
