/**
 * widget.ts — the visible ledger. Machinery pattern after the plan-mode
 * example (MIT); policy (what counts as shown) is ours. Renders the goal
 * and its steps into the widget area and the done-count into the status bar.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Runtime } from "./runtime.ts";

export function updateWidget(rt: Runtime, ctx: ExtensionContext) {
	if (!ctx.hasUI) return;
	const goal = rt.state?.goal;
	if (!goal || (goal.status !== "active" && goal.status !== "draft")) {
		// quick mode stays visible even with no goal — an invisible exemption
		// is a hole; the user must always see the hatch is open.
		if (rt.quickMode) {
			ctx.ui.setWidget("loop-coding", [ctx.ui.theme.fg("warning", "⚡ quick 模式开着:写操作不需要 goal")]);
		} else {
			ctx.ui.setWidget("loop-coding", undefined);
		}
		ctx.ui.setStatus("loop-coding", undefined);
		return;
	}
	const theme = ctx.ui.theme;
	const lines: string[] = [];
	lines.push(theme.fg("accent", `🎯 goal: ${goal.title}`) + theme.fg("muted", ` [${goal.status}]`));
	if (rt.quickMode) lines.push(theme.fg("warning", "⚡ quick 模式开着:写操作不需要 goal"));
	const open = rt.state.todos.filter((t) => t.goalId === goal.id && t.status !== "voided");
	for (const t of open) {
		const text = t.text.length > 60 ? `${t.text.slice(0, 57)}...` : t.text;
		if (t.status === "completed") lines.push(theme.fg("success", "✅ ") + theme.fg("muted", theme.strikethrough(text)));
		else if (t.status === "in_progress") lines.push(theme.fg("warning", `▶ ${text}`));
		else lines.push(`${theme.fg("muted", "☐ ")}${text}`);
	}
	const done = open.filter((t) => t.status === "completed").length;
	ctx.ui.setWidget("loop-coding", lines);
	ctx.ui.setStatus("loop-coding", theme.fg("accent", `🎯 ${done}/${open.length}`));
}
