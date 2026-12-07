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
import { applyUserVerdict, closeGoal, decideWriteGate, parseUserVerdictCommand, reconcileGoal, registerMutation } from "./state/store.ts";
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
			const goal = rt.state?.goal;
			if (!goal) {
				ctx.ui.notify("loop-coding:当前无 goal。让模型 create_goal 开始。", "info");
				return;
			}
			// /loop pass <id> · /loop fail <id> <reason> — the user's verdict on
			// acceptance steps. The model can write the checklist but never close
			// an item; this command is the only door.
			const verdict = parseUserVerdictCommand(args ?? "");
			if (verdict) {
				if (verdict.kind === "error") {
					ctx.ui.notify(verdict.message, "warning");
					return;
				}
				const r = applyUserVerdict(rt.state, verdict.id, verdict.kind, verdict.kind === "fail" ? verdict.reason : undefined);
				if (!r.ok) {
					ctx.ui.notify(r.error, "warning");
					return;
				}
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				ctx.ui.notify(
					verdict.kind === "pass" ? `✅ 验收步骤 #${verdict.id} 通过。` : `❌ 验收步骤 #${verdict.id} 打回:${verdict.reason}`,
					"info",
				);
				return;
			}
			// /loop close — the user hammers the final nail themselves. The point
			// is skipping the round-trip through the model (bad network, model
			// busy, trivial finish), NOT skipping acceptance: the bar is exactly
			// the same as the model's close_goal. Green means close; anything
			// missing means the command refuses and says what — no side door
			// for anyone, user included.
			if ((args ?? "").trim() === "close") {
				if (goal.status !== "active") {
					ctx.ui.notify(`goal 当前状态是 ${goal.status},没什么可关的。`, "warning");
					return;
				}
				const report = reconcileGoal(rt.state, { humanConfirmed: [] });
				if (!report.canClose) {
					ctx.ui.notify(
					`✋ 验收还没全绿,不能关——跟模型关门是同一个标准。差的项:\n${report.blockers.map((b) => `- ${b}`).join("\n")}`,
						"warning",
					);
					return;
				}
				closeGoal(rt.state);
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				ctx.ui.notify(`✅ goal「${goal.title}」验收全绿,由你亲手关闭。`, "info");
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
