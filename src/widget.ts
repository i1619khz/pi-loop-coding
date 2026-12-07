/**
 * widget.ts — the visible ledger. Two ledgers now: the development goal
 * (the model's steps) and the acceptance inbox (the user's verdicts).
 * Machinery pattern after the plan-mode example (MIT); policy (what counts
 * as shown) is ours. Rendering is a pure function of state so tests can
 * assert what the user sees without a terminal.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "./runtime.ts";
import type { LoopState } from "./state/types.ts";

export interface WidgetTheme {
	fg(color: string, text: string): string;
	strikethrough(text: string): string;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * What the widget shows, as plain lines. The acceptance section lists the
 * items still waiting for a verdict — that is the user's own to-do list, so
 * it must be visible without asking the model.
 */
export function composeWidgetLines(state: LoopState, theme: WidgetTheme, quickMode: boolean): string[] {
	const lines: string[] = [];

	const goal = state.goal;
	if (goal && (goal.status === "active" || goal.status === "draft")) {
		lines.push(theme.fg("accent", `🎯 goal: ${goal.title}`) + theme.fg("muted", ` [${goal.status}]`));
		const steps = state.todos.filter((t) => t.goalId === goal.id && t.status !== "voided");
		for (const t of steps) {
			const text = truncate(t.text, 60);
			if (t.status === "completed") lines.push(theme.fg("success", "✅ ") + theme.fg("muted", theme.strikethrough(text)));
			else if (t.status === "in_progress") lines.push(theme.fg("warning", `▶ ${text}`));
			else lines.push(`${theme.fg("muted", "☐ ")}${text}`);
		}
	}

	const acc = state.acceptance;
	if (acc && acc.status === "active") {
		const items = state.todos.filter((t) => t.goalId === acc.id);
		const open = items.filter((t) => t.status === "pending" || t.status === "in_progress");
		const done = items.filter((t) => t.status === "completed").length;
		const failed = items.filter((t) => t.status === "voided");
		lines.push(theme.fg("accent", `🧪 验收 ${done}/${items.length}${failed.length ? ` · 打回 ${failed.length}` : ""}`));
		// Failed items stay on screen with their reason: they are open problems,
		// not a closed record.
		for (const t of failed.slice(0, 4)) {
			lines.push(theme.fg("warning", `❌ #${t.id} ${truncate(t.text, 44)} —— ${truncate(t.voidReason ?? "", 24)}`));
		}
		if (failed.length > 4) lines.push(theme.fg("muted", `…还有 ${failed.length - 4} 条打回,敲 /loop 看全部`));
		const shown = open.slice(0, 6);
		for (const t of shown) lines.push(`${theme.fg("muted", "☐ ")}#${t.id} ${truncate(t.text, 56)}`);
		if (open.length > shown.length) lines.push(theme.fg("muted", `…还有 ${open.length - shown.length} 条,敲 /loop 看全部`));
	}

	if (quickMode) lines.push(theme.fg("warning", "⚡ quick 模式开着:写操作不需要 goal"));
	return lines;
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
	const acc = state.acceptance;
	if (acc && acc.status === "active") {
		const items = state.todos.filter((t) => t.goalId === acc.id);
		const done = items.filter((t) => t.status === "completed").length;
		parts.push(`🧪 ${done}/${items.length}`);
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
	if (acc) {
		lines.push("", `🧪 验收目标 #${acc.id} [${acc.status}]`);
		const items = state.todos.filter((t) => t.goalId === acc.id);
		if (items.length === 0) lines.push("  (没有验收项)");
		for (const t of items) {
			const mark = t.status === "completed" ? "✅" : t.status === "voided" ? "❌" : "☐";
			lines.push(`  ${mark} #${t.id} ${t.text}${t.voidReason ? ` (打回:${t.voidReason})` : ""}`);
		}
	}
	return lines.join("\n");
}

export function updateWidget(rt: Runtime, ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	const theme = ctx.ui.theme;
	const lines = composeWidgetLines(rt.state, theme as unknown as WidgetTheme, rt.quickMode);
	ctx.ui.setWidget("loop-coding", lines.length ? lines : undefined);
	ctx.ui.setStatus("loop-coding", composeStatusText(rt.state));
}
