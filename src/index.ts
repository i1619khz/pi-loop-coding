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
import { composeLoopStatusText, updateWidget } from "./widget.ts";
import { registerLoopTool } from "./tool-loop.ts";
import { registerCommitTool } from "./tool-commit.ts";
import { registerPromptSections } from "./prompt-sections.ts";
import { registerGates } from "./gates.ts";
import { registerCompactGuard } from "./compact-guard.ts";
import { applyUserVerdict, closeAcceptanceGoal, decideWriteGate, parseUserVerdictCommand, registerMutation, resolveVerdictTargets } from "./state/store.ts";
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
	registerIntentWrappedTools(
		pi,
		process.cwd(),
		"zh",
		(tool, intent) => {
			rt.recentIntents.push({ tool, intent, at: Date.now() });
			if (rt.recentIntents.length > 20) rt.recentIntents.shift();
		},
		// The write gate — the same decision the commit tool uses. Without this
		// argument the gate existed but nobody called it: edit/write sailed
		// through while the prompt claimed they were blocked.
		() => decideWriteGate(rt.state, rt.quickMode),
	);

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
		description: "Show status · /loop pass <id> · /loop fail <id> <reason> · /loop close · /loop quick",
		handler: async (args, ctx) => {
			// /loop quick — the user's own exemption hatch: small work (a typo,
			// a one-line tweak) proceeds without goal/branch/todos. Only the
			// user types it; the model can't self-declare smallness. Toggling
			// off is the same command again — visible in the widget while on.
			if ((args ?? "").trim() === "quick") {
				rt.quickMode = !rt.quickMode;
				rt.updateWidget(ctx);
				ctx.ui.notify(
					rt.quickMode
						? "⚡ quick 模式开了:小修小补不用建 goal。再敲一次 /loop quick 关上。"
						: "quick 模式关了:写操作重新需要 active goal。",
					"info",
				);
				return;
			}
			// /loop pass <id> · /loop fail <id> <reason> — the user's verdict on
			// acceptance steps. The model can write the checklist but never close
			// an item; this command is the only door. It must work even when the
			// development goal is already closed.
			const verdict = parseUserVerdictCommand(args ?? "");
			if (verdict) {
				if (verdict.kind === "error") {
					ctx.ui.notify(verdict.message, "warning");
					return;
				}
				const targets = resolveVerdictTargets(rt.state, verdict.ids);
				if (targets.length === 0) {
					ctx.ui.notify("没有待判定的验收项。", "info");
					return;
				}
				const results = targets.map((id) => ({
					id,
					result: applyUserVerdict(rt.state, id, verdict.kind, verdict.kind === "fail" ? verdict.reason : undefined),
				}));
				const done = results.filter((x) => x.result.ok);
				const missed = results.filter((x) => !x.result.ok);
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				const lines: string[] = [];
				if (done.length > 0) {
					lines.push(`✅ ${verdict.kind === "pass" ? "通过" : "打回"} ${done.length} 条:${done.map((x) => `#${x.id}`).join(" ")}`);
				}
				if (missed.length > 0) {
					lines.push(`⚠️ ${missed.length} 条没动:${missed.map((x) => `#${x.id} ${!x.result.ok ? x.result.error : ""}`).join("; ")}`);
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			// /loop close — the user closes their own inbox. The development goal
			// is the model's to close; this command is for the acceptance side,
			// and it refuses while any item still lacks a verdict.
			if ((args ?? "").trim() === "close") {
				const acc = rt.state?.acceptance;
				if (!acc || acc.status !== "active") {
					ctx.ui.notify("没有开着的验收目标可关。", "info");
					return;
				}
				const open = rt.state.todos.filter((t) => t.goalId === acc.id && (t.status === "pending" || t.status === "in_progress"));
				if (open.length > 0) {
					ctx.ui.notify(`还有 ${open.length} 条验收项没有结论,先用 /loop pass 或 /loop fail 判定。`, "warning");
					return;
				}
				const failed = rt.state.todos.filter((t) => t.origin === "acceptance" && t.status === "voided");
				if (failed.length > 0) {
					ctx.ui.notify(`还有 ${failed.length} 条打回项没处理,修完重判或用 /loop pass 改判后才能关。`, "warning");
					return;
				}
				closeAcceptanceGoal(rt.state);
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				ctx.ui.notify(`✅ 验收目标 #${acc.id} 关闭。`, "info");
				return;
			}
			const goal = rt.state?.goal;
			const acc = rt.state?.acceptance;
			if (!goal && !acc) {
				ctx.ui.notify("loop-coding:当前没有目标。让模型 create_goal 开始。", "info");
				return;
			}
			ctx.ui.notify(composeLoopStatusText(rt.state), "info");
		},
	});
}
