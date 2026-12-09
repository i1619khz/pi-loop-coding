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

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import { applyJudgeSelection, composeJudgeLines, judgeItems } from "./judge.ts";
import { composeLoopStatusText, updateWidget } from "./widget.ts";
import { registerLoopTool } from "./tool-loop.ts";
import { registerCommitTool } from "./tool-commit.ts";
import { registerPromptSections } from "./prompt-sections.ts";
import { registerGates } from "./gates.ts";
import { registerCompactGuard } from "./compact-guard.ts";
import {
	applyUserVerdict,
	cancelAcceptanceItem,
	closeAcceptanceGoal,
	decideWriteGate,
	parseUserVerdictCommand,
	parseVerdictSelector,
	registerAction,
	registerMutation,
	resolveVerdictTargets,
} from "./state/store.ts";
import { projectToFile } from "./persist/projection.ts";
import { intentRendererResolver, registerIntentWrappedTools } from "./intent/wrap.ts";
import { loopToolRendererResolver } from "./render/loop-render.ts";

async function runVerdictPicker(rt: Runtime, ctx: ExtensionCommandContext, kind: "pass" | "fail"): Promise<void> {
	const items = judgeItems(rt.state, kind);
	if (items.length === 0) {
		ctx.ui.notify("没有待判定的验收项。", "info");
		return;
	}
	if (!ctx.hasUI) {
		ctx.ui.notify("这个命令需要交互界面。", "error");
		return;
	}
	const selected = await ctx.ui.custom<number[] | undefined>((tui, theme, keybindings, done) => {
		let cursor = 0;
		const chosen = new Set<number>();
		let cachedWidth: number | undefined;
		let cachedLines: string[] | undefined;
		const invalidate = () => {
			cachedWidth = undefined;
			cachedLines = undefined;
		};
		return {
			render(width: number): string[] {
				if (cachedLines && cachedWidth === width) return cachedLines;
				cachedWidth = width;
				cachedLines = composeJudgeLines(
					items,
					cursor,
					chosen,
					theme as unknown as { fg(color: string, text: string): string },
					width,
					kind,
				);
				return cachedLines;
			},
			handleInput(data: string): void {
				if (keybindings.matches(data, "tui.select.up")) {
					cursor = (cursor - 1 + items.length) % items.length;
				} else if (keybindings.matches(data, "tui.select.down")) {
					cursor = (cursor + 1) % items.length;
				} else if (data === " ") {
					const id = items[cursor].id;
					if (chosen.has(id)) chosen.delete(id);
					else chosen.add(id);
				} else if (keybindings.matches(data, "tui.select.confirm")) {
					done([...chosen]);
					return;
				} else if (keybindings.matches(data, "tui.select.cancel")) {
					done(undefined);
					return;
				} else {
					return;
				}
				invalidate();
				tui.requestRender();
			},
			invalidate,
		};
	});
	if (!selected || selected.length === 0) return;
	let reason: string | undefined;
	if (kind === "fail") {
		reason = await ctx.ui.input("打回原因", "写一句哪里不对,会记在每一条上");
		if (!reason?.trim()) {
			ctx.ui.notify("没有写原因,没有打回。", "info");
			return;
		}
	}
	const result = applyJudgeSelection(rt.state, selected, kind, reason?.trim());
	rt.persist();
	projectToFile(rt.state, ctx.cwd).catch(() => {});
	rt.updateWidget(ctx);
	const verb = kind === "pass" ? "通过" : "打回";
	const lines = [`✅ ${verb} ${result.done.length} 条` + (result.done.length ? `:${result.done.map((id) => `#${id}`).join(" ")}` : "")];
	if (result.missed.length) lines.push(`⚠️ ${result.missed.length} 条没动:${result.missed.map((m) => `#${m.id} ${m.error}`).join("; ")}`);
	ctx.ui.notify(lines.join("\n"), "info");
}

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
		() => {
			const refusal = decideWriteGate(rt.state, rt.quickMode);
			// The scoreboard: a gate that never fires is a gate that isn't there.
			if (refusal) rt.state.stats.writeGateRefusals++;
			return refusal;
		},
	);

	// Event-side modules, one file each.
	registerPromptSections(rt, "zh");
	registerGates(rt);
	registerCompactGuard(rt);

	// mutationSeq — increments only for mutations that actually happened:
	// tool_result (post-execution) with no error. A blocked or failed edit
	// must not invalidate evidence; a successful one must never escape.
	pi.on("tool_result", async (event) => {
		// The loop tool manages the process; everything else is actual work.
		if (event.toolName !== "loop") registerAction(rt.state);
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

	const loopHandler = async (args: string | undefined, ctx: ExtensionCommandContext): Promise<void> => {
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
	};

	pi.registerCommand("loop", {
		description: "Show status · /loop pass [id|50-52|all] · /loop fail [id|50-52|all] <reason> · /loop close · /loop quick",
		handler: loopHandler,
	});

	pi.registerCommand("loop-pass", {
		description: "验收通过:不带编号时打开勾选清单,带编号时直接批量通过",
		handler: async (args, ctx) => {
			if (!(args ?? "").trim()) {
				await runVerdictPicker(rt, ctx, "pass");
				return;
			}
			await loopHandler(`pass ${args}`.trim(), ctx);
		},
	});

	pi.registerCommand("loop-fail", {
		description: "验收打回:不带编号时打开勾选清单并问原因,带编号时直接批量打回",
		handler: async (args, ctx) => {
			if (!(args ?? "").trim()) {
				await runVerdictPicker(rt, ctx, "fail");
				return;
			}
			await loopHandler(`fail ${args}`.trim(), ctx);
		},
	});

	pi.registerCommand("loop-close", {
		description: "关闭验收目标:所有验收项都要有结论",
		handler: async (_args, ctx) => {
			await loopHandler("close", ctx);
		},
	});

	pi.registerCommand("loop-quick", {
		description: "开关 quick 模式:小修小补不需要 goal",
		handler: async (_args, ctx) => {
			await loopHandler("quick", ctx);
		},
	});

	pi.registerCommand("loop-drop", {
		description: "取消验收项:需求消失了,不算失败也不拦关门",
		handler: async (args, ctx) => {
			const sel = parseVerdictSelector(args ?? "");
			if (!sel) {
				ctx.ui.notify("用法:/loop-drop <编号|50-52|all>", "warning");
				return;
			}
			const targets = resolveVerdictTargets(rt.state, sel);
			if (targets.length === 0) {
				ctx.ui.notify("没有可取消的验收项。", "info");
				return;
			}
			const done: number[] = [];
			const missed: string[] = [];
			for (const id of targets) {
				const r = cancelAcceptanceItem(rt.state, id);
				if (r.ok) done.push(id);
				else missed.push(`#${id} ${r.ok ? "" : r.error}`);
			}
			rt.persist();
			projectToFile(rt.state, ctx.cwd).catch(() => {});
			rt.updateWidget(ctx);
			const lines = [`⊘ 取消 ${done.length} 条` + (done.length ? `:${done.map((id) => `#${id}`).join(" ")}` : "")];
			if (missed.length) lines.push(`⚠️ ${missed.length} 条没动:${missed.join("; ")}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("loop-explore", {
		description: "进入或退出探索模式:先讨论清楚，再建 goal",
		handler: async (args, ctx) => {
			const topic = (args ?? "").trim();
			if (!topic) {
				if (!rt.state.exploring) {
					ctx.ui.notify("现在不在探索模式。用法:/loop-explore <话题>");
					return;
				}
				rt.state.exploring = undefined;
				rt.persist();
				rt.updateWidget(ctx);
				ctx.ui.notify("退出探索模式。", "info");
				return;
			}
			rt.state.exploring = { topic, startedAt: new Date().toISOString() };
			rt.persist();
			rt.updateWidget(ctx);
			ctx.ui.notify(`🔍 探索模式：${topic}\n讨论清楚后再建 goal —— 建的时候必须写「我理解你要的是」和「这次不做」。`);
			// The topic IS the message: sending it here means one command starts
			// the discussion, instead of the user saying the same thing twice.
			void pi.sendUserMessage(topic);
		},
	});

	pi.registerCommand("loop-gap", {
		description: "改周期性汇报的间隔:多少动作没说话就拦一次（默认 8）",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			if (!raw) {
				ctx.ui.notify(`现在每 ${rt.state.reportGap} 个动作没说话就拦一次。改法:/loop-gap <数字>`);
				return;
			}
			const n = Number(raw);
			if (!Number.isInteger(n) || n < 1 || n > 100) {
				ctx.ui.notify("要一个 1 到 100 的整数。", "warning");
				return;
			}
			rt.state.reportGap = n;
			rt.persist();
			rt.updateWidget(ctx);
			ctx.ui.notify(`周期性汇报间隔改成 ${n} 个动作。`, "info");
		},
	});

	// F5: resume after Esc interrupts the model. omp calls agent.continue() and
	// no message enters the transcript; pi's extension API doesn't expose
	// continue, so the closest equivalent is a hidden custom message that still
	// triggers a turn — the model resumes, the visible transcript stays clean.
	pi.registerShortcut("f5", {
		description: "继续上次被打断的输出",
		handler: (ctx) => {
			if (!ctx.isIdle()) {
				ctx.ui.notify("模型还在输出,不用按 F5", "info");
				return;
			}
			void pi.sendMessage({ customType: "loop-continue", content: "继续", display: false }, { triggerTurn: true });
		},
	});
}
