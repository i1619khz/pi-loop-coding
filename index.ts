/**
 * pi-loop-coding — mechanism-enforced fixed-process loop for pi.
 *
 * Design docs: docs/design/00-06. The one-line philosophy:
 * mechanisms don't dictate what the model does — they mandate that certain
 * artifacts (goal, ledger, verify evidence, review verdict) exist,
 * explicitly and visibly, at the checkpoints.
 *
 * Skeleton status: MVP. See todo list in docs/design/README issues.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { replayFromBranch, STATE_ENTRY_TYPE } from "./state/replay.ts";
import {
	abandonGoal,
	activateGoal,
	addTodos,
	amendCriteria,
	closeGoal,
	completeTodo,
	createGoal,
	reconcileGoal,
	recordEvidence,
	registerMutation,
	startTodo,
	voidTodo,
} from "./state/store.ts";
import { type Criterion, type LoopState } from "./state/types.ts";
import { projectToFile } from "./persist/projection.ts";
import { intentPromptGuideline, registerIntentWrappedTools } from "./intent/wrap.ts";

export default function loopCoding(pi: ExtensionAPI) {
	let state: LoopState;
	/** Latest intent declarations per tool — drift signal source (doc 02). */
	const recentIntents: { tool: string; intent: string; at: number }[] = [];
	const INTENT_LANG = "zh" as const;

	const reconstruct = (ctx: ExtensionContext) => {
		state = replayFromBranch(ctx);
		updateWidget(ctx);
	};

	function persist() {
		pi.appendEntry(STATE_ENTRY_TYPE, state);
	}

	// -----------------------------------------------------------------------
	// Widget — visible ledger (machinery pattern after plan-mode example, MIT)
	// -----------------------------------------------------------------------

	function updateWidget(ctx: ExtensionContext) {
		if (!ctx.hasUI) return;
		const goal = state?.goal;
		if (!goal || (goal.status !== "active" && goal.status !== "draft")) {
			ctx.ui.setWidget("loop-coding", undefined);
			ctx.ui.setStatus("loop-coding", undefined);
			return;
		}
		const theme = ctx.ui.theme;
		const lines: string[] = [];
		lines.push(theme.fg("accent", `🎯 goal: ${goal.title}`) + theme.fg("muted", ` [${goal.status}]`));
		const open = state.todos.filter((t) => t.goalId === goal.id && t.status !== "voided");
		for (const t of open) {
			const text = t.text.length > 60 ? `${t.text.slice(0, 57)}...` : t.text;
			if (t.status === "completed") lines.push(theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(text)));
			else if (t.status === "in_progress") lines.push(theme.fg("warning", `▶ ${text}`));
			else lines.push(`${theme.fg("muted", "☐ ")}${text}`);
		}
		const done = open.filter((t) => t.status === "completed").length;
		ctx.ui.setWidget("loop-coding", lines);
		ctx.ui.setStatus("loop-coding", theme.fg("accent", `🎯 ${done}/${open.length}`));
	}

	// -----------------------------------------------------------------------
	// The loop tool — single entry, the protocol manual lives in description
	// -----------------------------------------------------------------------

	const CriterionSchema = Type.Object({
		n: Type.Number({ description: "稳定序号,1 起" }),
		kind: Type.Union([Type.Literal("machine"), Type.Literal("review"), Type.Literal("human")], {
			description: "验证方式:machine=verify命令exit code;review=隔离审查判定;human=只有用户能判",
		}),
		text: Type.String({ description: "自然语言验收标准" }),
		proof: Type.Optional(Type.String({ description: "machine 类可选:验证输出中必须出现的具名用例子串" })),
	});

	pi.registerTool({
		name: "loop",
		label: "Loop",
		description: `pi-loop-coding 流程账本。固定流程:goal 草案 → 激活(验收标准冻结) → 分解 todo → 执行 → verify → 对账关闭。
规则摘要(详见各 action 错误信息):
- 单活跃 goal;新 goal 前必须显式关闭/作废旧的;
- todo 必须挂在 active goal 下,同一时间最多一个 in_progress;
- 完成 todo/goal 不靠宣布:goal 关闭需要 reconcile 对账全过;
- verify 由本工具亲自执行验证命令,不接受口述;
- verify 之后任何 edit/write 都会使证据过期,必须重新 verify;
- 作废 goal/todo、修订验收标准都必须显式给理由。`,
		parameters: Type.Object({
			action: Type.Union(
				[
					Type.Literal("create_goal"),
					Type.Literal("activate_goal"),
					Type.Literal("amend_criteria"),
					Type.Literal("abandon_goal"),
					Type.Literal("add_todos"),
					Type.Literal("start_todo"),
					Type.Literal("complete_todo"),
					Type.Literal("void_todo"),
					Type.Literal("verify"),
					Type.Literal("reconcile"),
					Type.Literal("close_goal"),
					Type.Literal("get_status"),
				] as const,
				{ description: "操作类型" },
			),
			title: Type.Optional(Type.String({ description: "goal 标题(create_goal)" })),
			requirement: Type.Optional(Type.String({ description: "需求重述:用户到底要什么,用用户的语言(create_goal)" })),
			criteria: Type.Optional(Type.Array(CriterionSchema, { description: "验收标准 3-7 条,每条必须带 kind 标签(activate_goal/amend_criteria)" })),
			verifyCommand: Type.Optional(Type.Array(Type.String(), { description: "验证命令数组,如 [\"npm\",\"test\"](activate_goal)" })),
			what: Type.Optional(Type.String({ description: "修订内容描述(amend_criteria)" })),
			why: Type.Optional(Type.String({ description: "修订/作废理由——必填,显式性原则" })),
			todos: Type.Optional(Type.Array(Type.String(), { description: "步骤文本列表(add_todos)" })),
			rework: Type.Optional(Type.Boolean({ description: "是否返工追加项(add_todos)" })),
			id: Type.Optional(Type.Number({ description: "todo id(start/complete/void)" })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const fail = (error: string) => ({
				content: [{ type: "text" as const, text: `❌ ${error}` }],
				details: state,
			});
			const done = (text: string) => {
				persist();
				projectToFile(state, ctx.cwd).catch(() => {});
				updateWidget(ctx);
				return { content: [{ type: "text" as const, text }], details: state };
			};

			switch (params.action) {
				case "create_goal": {
					if (!params.title || !params.requirement) return fail("create_goal 需要 title 和 requirement(需求重述)。");
					const r = createGoal(state, params.title, params.requirement);
					if ("error" in r) return fail(r.error);
					return done(`📋 goal 草案 #${r.goal.id} 已立:「${r.goal.title}」\n下一步:侦察/澄清后用 activate_goal 冻结验收标准。`);
				}
				case "activate_goal": {
					const r = activateGoal(state, (params.criteria ?? []) as Criterion[], params.verifyCommand);
					if (!r.ok) return fail(r.error);
					return done(`🎯 goal 已激活,验收标准冻结(${state.goal?.criteria.length} 条)。\n下一步:add_todos 分解步骤,获批后执行。`);
				}
				case "amend_criteria": {
					if (!params.what || !params.why) return fail("修订验收标准必须给 what(改了什么)和 why(为什么)——显式防漂移。");
					const r = amendCriteria(state, params.what, params.why, (params.criteria ?? []) as Criterion[]);
					if (!r.ok) return fail(r.error);
					return done(`✏️ 验收标准已修订并落档:${params.what}`);
				}
				case "abandon_goal": {
					if (!params.why) return fail("作废 goal 必须给理由(why)——作废是合法决定,但必须显式。");
					const r = abandonGoal(state, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🗑️ goal 已作废:${params.why}\n账本保留记录。`);
				}
				case "add_todos": {
					if (!params.todos?.length) return fail("add_todos 需要 todos 数组。");
					const r = addTodos(state, params.todos.map((text) => ({ text, rework: params.rework })));
					if (!r.ok) return fail(r.error);
					return done(`📝 已追加 ${params.todos.length} 个步骤${params.rework ? "(返工)" : ""}。start_todo 开始第一个。`);
				}
				case "start_todo": {
					const r = startTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`▶ 步骤 #${params.id} 进行中。`);
				}
				case "complete_todo": {
					const r = completeTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`☑ 步骤 #${params.id} 完成。`);
				}
				case "void_todo": {
					if (!params.why) return fail("作废步骤必须给理由(why)。");
					const r = voidTodo(state, params.id ?? -1, params.why);
					if (!r.ok) return fail(r.error);
					return done(`〜 步骤 #${params.id} 作废:${params.why}`);
				}
				case "verify": {
					const goal = state.goal;
					if (!goal?.verifyCommand?.length) return fail("goal 没有验证命令——activate_goal 时应提供 verifyCommand。");
					const [cmd, ...args] = goal.verifyCommand;
					const result = await pi.exec(cmd, args, { signal, timeout: 300_000, cwd: ctx.cwd });
					const output = `${result.stdout}\n${result.stderr}`.trim();
					const tail = output.slice(-4000);
					const ev = recordEvidence(state, {
						command: goal.verifyCommand,
						exitCode: result.code,
						outputTail: tail,
						truncated: result.truncated,
						killed: result.killed,
					});
					if (result.code === 0) {
						return done(
							`✅ verify 通过(exit 0,证据 #${ev.id},mutationSeq=${ev.mutationSeq})。\n` +
								`⚠️ 注意:此后任何 edit/write 都会使本证据过期。\n输出尾部:\n${tail.slice(-800)}`,
						);
					}
					const circuit = state.circuitFailures >= 2 ? `\n🚨 相同签名失败已连续 ${state.circuitFailures} 次——停下来换思路,或向用户求助,不要原样重试。` : "";
					return done(`❌ verify 失败(exit ${result.code},证据 #${ev.id})。失败输出尾部:\n${tail.slice(-1200)}${circuit}`);
				}
				case "reconcile": {
					const report = reconcileGoal(state, { humanConfirmed: [], reviewPassed: undefined });
					const lines = report.criteriaResults.map((r) => {
						const icon = r.verdict === "pass" ? "✅" : r.verdict === "fail" ? "❌" : "❓";
						return `${icon} ${r.n}. [${r.kind}] ${r.text} —— ${r.detail}`;
					});
					lines.push(report.canClose ? "\n🎉 对账全部通过,可以 close_goal。" : `\n⛔ 暂不可关闭:\n${report.blockers.map((b) => `- ${b}`).join("\n")}`);
					return done(`📊 对账报告:\n${lines.join("\n")}`);
				}
				case "close_goal": {
					// Human criteria are not auto-confirmable; in MVP, strict: they must be pass via review or user interaction.
					const report = reconcileGoal(state, { humanConfirmed: [], reviewPassed: undefined });
					if (!report.canClose) {
						return fail(`对账未过,不许关闭:\n${report.blockers.map((b) => `- ${b}`).join("\n")}\n先解决问题再 close_goal。`);
					}
					const r = closeGoal(state);
					if (!r.ok) return fail(r.error);
					return done(`🎉 goal「${state.goal?.title}」对账关闭。账本已归档。`);
				}
				case "get_status": {
					const goal = state.goal;
					if (!goal) return done("当前无 goal。create_goal 开始。");
					const todos = state.todos
						.filter((t) => t.goalId === goal.id)
						.map((t) => `${t.status === "completed" ? "☑" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐"} #${t.id} ${t.text}${t.voidReason ? `(作废:${t.voidReason})` : ""}`);
					return done(
						`🎯 goal #${goal.id}「${goal.title}」[${goal.status}] phase=${state.phase}\n` +
							`验收标准:\n${goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`).join("\n")}\n` +
							`步骤:\n${todos.join("\n") || "  (无)"}\n` +
							`mutationSeq=${state.mutationSeq} circuitFailures=${state.circuitFailures}`,
					);
				}
			}
		},
	});

	// -----------------------------------------------------------------------
	// Intent declaration — read/bash/edit/write shadowed with required `i`
	// -----------------------------------------------------------------------

	registerIntentWrappedTools(pi, process.cwd(), INTENT_LANG, (tool, intent) => {
		recentIntents.push({ tool, intent, at: Date.now() });
		if (recentIntents.length > 20) recentIntents.shift();
	});

	// Inject the intent guidance into the system prompt via sections — one
	// voice, same module as the goal anchor (single-voice axiom, doc 00).
	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions?.sections as Record<string, string> | undefined;
		if (!sections) return undefined;
		sections["loop-coding-intent"] = intentPromptGuideline(INTENT_LANG);
		return undefined;
	});

	// -----------------------------------------------------------------------
	// mutationSeq tracking — any edit/write invalidates verify evidence
	// -----------------------------------------------------------------------

	// mutationSeq must increment only for mutations that actually happened:
	// tool_result (post-execution), not tool_call (pre-execution) — a blocked
	// or failed edit must not invalidate evidence (false kill), and a
	// successful one must never escape (missed kill). isError guard excludes
	// failed writes.
	pi.on("tool_result", async (event) => {
		if ((event.toolName === "edit" || event.toolName === "write") && !event.isError) {
			registerMutation(state);
			persist();
		}
		return undefined;
	});

	// -----------------------------------------------------------------------
	// Drift anchor — cache-friendly dynamic injection via sections (doc 00)
	// -----------------------------------------------------------------------

	pi.on("before_agent_start", async (event) => {
		const goal = state?.goal;
		if (!goal || goal.status !== "active") return;
		const sections = event.systemPromptOptions?.sections as Record<string, string> | undefined;
		if (!sections) return;
		const current = state.todos.find((t) => t.status === "in_progress");
		const pending = state.todos.filter((t) => t.status === "pending");
		sections["loop-coding-goal"] = [
			`<loop-goal id="${goal.id}">`,
			`目标:${goal.title}`,
			`需求:${goal.requirement}`,
			`验收标准(冻结,修订须显式):`,
			...goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`),
			current ? `当前步骤:#${current.id} ${current.text}` : "当前无进行中步骤",
			pending.length ? `待办:${pending.map((t) => `#${t.id}`).join(",")}` : "无待办步骤",
			`mutationSeq=${state.mutationSeq}`,
			`</loop-goal>`,
		].join("\n");
		return undefined;
	});

	// -----------------------------------------------------------------------
	// Settle gate — no clocking out with an unreconciled ledger (doc 00/04)
	// -----------------------------------------------------------------------

	// Escape-hatch discipline: the gate may nudge, but never wedges the agent
	// forever. After MAX_NUDGES unanswered continuations it lets the run
	// settle — the incomplete ledger stays in the file projection as a scar,
	// and the next run's goal anchor will surface it again.
	const MAX_NUDGES = 2;
	let nudgesThisRun = 0;
	pi.on("agent_start", async () => {
		nudgesThisRun = 0;
	});

	pi.on("agent_before_settle", async (event) => {
		if (nudgesThisRun >= MAX_NUDGES) return undefined;
		const goal = state?.goal;

		// Case 1: active goal that hasn't been reconciled closed.
		if (goal?.status === "active") {
			const report = reconcileGoal(state, { humanConfirmed: [], reviewPassed: undefined });
			if (!report.canClose) {
				nudgesThisRun++;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "loop-coding-settle-gate",
							content:
								`[loop-coding 收工关卡] goal「${goal.title}」账本未平,不许收工:\n` +
								report.blockers.map((b) => `- ${b}`).join("\n") +
								`\n合法出路只有三条:\n` +
								`1. 补齐证据链(verify/reconcile/close_goal);\n` +
								`2. 显式作废(abandon_goal 带理由)——作废是合法决定;\n` +
								`3. 向用户说明情况,由用户决定是否放行。\n` +
								`(本提示最多出现 ${MAX_NUDGES} 次,这是第 ${nudgesThisRun} 次)`,
							display: false,
						},
					],
					continue: true,
				};
			}
			return undefined;
		}

		// Case 2: mutations happened but no goal was ever created — the model
		// did unstructured work entirely outside the loop. Nudge once to
		// surface it; do not force (the user may have wanted a quick hack).
		if (!goal && state.mutationSeq > 0 && nudgesThisRun === 0) {
			nudgesThisRun++;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message" as const,
						customType: "loop-coding-settle-gate",
						content:
							`[loop-coding 提示] 本次会话发生了 ${state.mutationSeq} 次文件修改,但从未立 goal。` +
							`如果这是有规模的开发任务,下次请先用 loop create_goal 立项;如果是有意的快改,忽略本提示即可。`,
						display: false,
					},
				],
				continue: false as const,
			};
		}
		return undefined;
	});

	// -----------------------------------------------------------------------
	// Session lifecycle — branch-aware reconstruction
	// -----------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => reconstruct(ctx));
	pi.on("session_tree", async (_event, ctx) => reconstruct(ctx));
	// Note: session switch/fork replacement re-runs session_start in the
	// replacement context — reconstruct is already covered.

	pi.registerCommand("loop", {
		description: "Show loop-coding status",
		handler: async (_args, ctx) => {
			const goal = state?.goal;
			if (!goal) {
				ctx.ui.notify("loop-coding:当前无 goal。让模型 create_goal 开始。", "info");
				return;
			}
			const lines = [
				`goal #${goal.id}「${goal.title}」[${goal.status}] phase=${state.phase}`,
				...state.todos.filter((t) => t.goalId === goal.id).map((t) => `  ${t.status} #${t.id} ${t.text}`),
				`mutationSeq=${state.mutationSeq} 证据数=${state.evidence.length}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
