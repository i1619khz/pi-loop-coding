/**
 * pi-loop-coding — mechanism-enforced fixed-process loop for pi.
 *
 * Design docs: docs/design/00-06. The one-line philosophy:
 * mechanisms don't dictate what the model does — they mandate that certain
 * artifacts (goal, ledger, verify evidence, review verdict) exist,
 * explicitly and visibly, at the checkpoints.
 *
 * This file is pure wiring: create the runtime, hand it to each module,
 * connect the lifecycle. Policy lives in state/store.ts; each module owns
 * one responsibility — read its header to see which.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createRuntime } from "./runtime.ts";
import { updateWidget } from "./widget.ts";
import { registerLoopTool } from "./tool-loop.ts";
import { registerCommitTool } from "./tool-commit.ts";
import { registerPromptSections } from "./prompt-sections.ts";
import { registerGates } from "./gates.ts";
import { registerCompactGuard } from "./compact-guard.ts";
import { closeGoal, reconcileGoal, registerMutation } from "./state/store.ts";
import { projectToFile } from "./persist/projection.ts";
import { intentRendererResolver, registerIntentWrappedTools } from "./intent/wrap.ts";
import { loopToolRendererResolver } from "./render/loop-render.ts";

export default function loopCoding(pi: ExtensionAPI) {
	const rt = createRuntime(pi);
	rt.updateWidget = (ctx) => updateWidget(rt, ctx);

	// Tools — the loop ledger and the shell-free committer.
	registerLoopTool(rt);
	registerCommitTool(rt);

	// Intent declaration — read/bash/edit/write shadowed with required `i`.
	// Renderers live in pi's resolution chain (registerToolRenderer), never
	// stuffed into tool definitions — the chain falls back to param-dump.
	pi.registerToolRenderer(intentRendererResolver);
	pi.registerToolRenderer(loopToolRendererResolver);
	registerIntentWrappedTools(pi, process.cwd(), "zh", (tool, intent) => {
		rt.recentIntents.push({ tool, intent, at: Date.now() });
		if (rt.recentIntents.length > 20) rt.recentIntents.shift();
	});

	// Event-side modules, one file each.
	registerPromptSections(rt, "zh");
	registerGates(rt);
	registerCompactGuard(rt);

	// mutationSeq — increments only for mutations that actually happened:
	// tool_result (post-execution) with no error. A blocked or failed edit
	// must not invalidate evidence; a successful one must never escape.
	pi.on("tool_result", async (event) => {
		if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
			registerMutation(rt.state);
			rt.persist();
		}
		return undefined;
	});

	// Session lifecycle — branch-aware reconstruction. Session switch/fork
	// replacement re-runs session_start in the replacement context, so
	// reconstruct is already covered.
	pi.on("session_start", async (_event, ctx) => rt.reconstruct(ctx));
	pi.on("session_tree", async (_event, ctx) => rt.reconstruct(ctx));

	pi.registerCommand("loop", {
		description: "Show loop-coding status · /loop close closes the goal by your own hand",
		handler: async (args, ctx) => {
			const goal = rt.state?.goal;
			if (!goal) {
				ctx.ui.notify("loop-coding:当前无 goal。让模型 create_goal 开始。", "info");
				return;
			}
			// /loop close — the user closes the goal by their own hand, skipping
			// acceptance. Their authority, their clock; the ledger records what
			// was still unmet so the close never looks like a clean pass.
			if ((args ?? "").trim() === "close") {
				if (goal.status !== "active") {
					ctx.ui.notify(`goal 当前状态是 ${goal.status},没什么可关的。`, "warning");
					return;
				}
					const report = reconcileGoal(rt.state, { humanConfirmed: [] });
				if (report.canClose) {
					ctx.ui.notify("验收其实全绿了——让模型跑 close_goal 正常关门更好,不用你动手。", "info");
					return;
				}
				const unmet = report.blockers;
				// Show what is about to close BEFORE closing: the title, the
				// unfinished steps, the unmet criteria. The user must never have
				// to trust memory about which goal they are killing.
				const openTodos = rt.state.todos.filter((t) => t.goalId === goal.id && t.status !== "completed" && t.status !== "voided");
				const summary = [
					`goal #${goal.id}「${goal.title}」`,
					openTodos.length ? `未完成步骤:${openTodos.map((t) => `#${t.id} ${t.text}`).join("; ")}` : "步骤都已完成",
					`未达标 ${unmet.length} 项:`,
					...unmet.map((b) => `- ${b}`),
					"",
					"关闭后这些未达标项会写进公开记录。确定要关?",
				].join("\n");
				const yes = await ctx.ui.confirm("手动关闭 goal", summary);
				if (!yes) {
					ctx.ui.notify("没关,goal 还开着。", "info");
					return;
				}
				closeGoal(rt.state, { byUser: true, unmet });
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				ctx.ui.notify(
					`🤚 goal「${goal.title}」由你亲手关闭。未达标的 ${unmet.length} 项已记入公开记录:\n${unmet.map((b) => `- ${b}`).join("\n")}`,
					"warning",
				);
				return;
			}
			const lines = [
				`goal #${goal.id}「${goal.title}」[${goal.status}] phase=${rt.state.phase}`,
				...rt.state.todos.filter((t) => t.goalId === goal.id).map((t) => `  ${t.status} #${t.id} ${t.text}`),
				`修改次数=${rt.state.mutationSeq} 验证记录数=${rt.state.evidence.length}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
