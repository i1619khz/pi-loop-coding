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
	decideNoGoalNudge,
	decideSettleNudge,
	initialSettleNudge,
	judgeNonceAnswer,
	logNonceFailure,
	makeNonce,
	updateVerifyCommand,
	closeGoal,
	completeTodo,
	createGoal,
	reconcileGoal,
	recordReview,
	recordEvidence,
	registerMutation,
	startTodo,
	voidTodo,
	branchModeCommitHint,
} from "./state/store.ts";
import { type Criterion, EMPTY_STATE, type LoopState } from "./state/types.ts";
import { projectToFile } from "./persist/projection.ts";
import { createBranch, createCommit, gitStatus, goalBranchName, mergeBase, type GitExec } from "./state/git.ts";
import { intentPromptGuideline, intentRendererResolver, registerIntentWrappedTools } from "./intent/wrap.ts";
import { loopToolRendererResolver } from "./render/loop-render.ts";
import { collectAssistantSpeech, composeJargonNudge, composeSpeechPrompt, jargonLedgerDetails, scanJargon } from "./speech/lint.ts";

export default function loopCoding(pi: ExtensionAPI) {
	/** Minimal git runner over pi.exec — never shell, never mutating beyond checkout -b. */
	const gitExec: GitExec = async (cmd, args, cwd) => {
		const r = await pi.exec(cmd, args, { cwd, timeout: 30_000 });
		return { code: r.code, stdout: r.stdout, stderr: r.stderr };
	};
	// Lazily copied from EMPTY_STATE until reconstruct() runs — in
	// --no-session mode session lifecycle events may not fire, and the
	// ledger must still work.
	let state: LoopState = { ...EMPTY_STATE, todos: [], evidence: [] };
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
			if (t.status === "completed") lines.push(theme.fg("success", "✅ ") + theme.fg("muted", theme.strikethrough(text)));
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
		description: `开发流程记录工具。规矩:先定 goal(要做什么、做到什么程度算完),再拆步骤,一步步做,做完要验证,全部验收标准过了才算完。
- 同一时间只能有一个进行中的 goal;想换目标,先把当前的做完或作废;
- 步骤(todo)必须属于某个 goal;同一时间只能做一步;
- 说做完了没用:要跑 verify 验证命令,通过了才算数;
- 验证通过后只要再改过任何文件,之前的验证就作废,必须重跑;
- 作废、改验收标准都可以,但必须写明原因,不许悄悄改。`,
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
					Type.Literal("set_verify_command"),
					Type.Literal("verify"),
					Type.Literal("review"),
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
			branchMode: Type.Optional(Type.Boolean({ description: "分支模式:一个目标一个分支,审查按 PR 审。重活开,轻活不开(activate_goal)" })),
			what: Type.Optional(Type.String({ description: "修订内容描述(amend_criteria)" })),
			why: Type.Optional(Type.String({ description: "原因——作废和修改验收标准时必填,不许悄悄改" })),
			todos: Type.Optional(
				Type.Array(
					Type.Union([
						Type.String(),
						Type.Object({
							text: Type.String({ description: "步骤文本" }),
							activeForm: Type.Optional(Type.String({ description: "进行时展示语,如「正在写测试」" })),
							description: Type.Optional(Type.String({ description: "详细说明" })),
							blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "前置步骤 id——它们完成前本步骤不能开始。不能引用同批次的步骤" })),
						}),
					]),
					{ description: "步骤列表(add_todos):简单步骤直接写字符串,需要前置依赖或进行时展示语的用对象" },
				),
			),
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
					// Branch mode: create the goal's branch BEFORE freezing — the
					// branch is part of the contract. Plugin creates branches but
					// never commits/pushes/merges; those belong to the user.
					let branchOpts: { branchMode?: boolean; branchName?: string; baseBranch?: string } | undefined;
					if (params.branchMode) {
						const st = await gitStatus(gitExec, ctx.cwd);
						if (!st.isRepo) return fail("分支模式需要项目在 git 仓库里——当前目录不是仓库。");
						if (st.dirty) return fail("工作区还有没提交的改动——分支模式要求干净起步,先提交或暂存再激活。");
						const goalId = state.goal?.id ?? state.nextGoalId;
						const branchName = goalBranchName(goalId, state.goal?.title ?? "goal");
						const createErr = await createBranch(gitExec, ctx.cwd, branchName);
						if (createErr) return fail(createErr);
						branchOpts = { branchMode: true, branchName, baseBranch: st.branch ?? "main" };
					}
					const r = activateGoal(state, (params.criteria ?? []) as Criterion[], params.verifyCommand, branchOpts);
					if (!r.ok) return fail(r.error);
					const branchLine = branchOpts ? `\n分支模式:已在 ${branchOpts.branchName} 上(基分支 ${branchOpts.baseBranch})。每个步骤完成记得提交;合并回主分支由你自己来。` : "";
					return done(`🎯 goal 已激活,验收标准冻结(${state.goal?.criteria.length} 条)。${branchLine}\n下一步:add_todos 分解步骤,获批后执行。`);
				}
				case "amend_criteria": {
					if (!params.what || !params.why) return fail("修改验收标准必须写清楚:what 改了什么,why 为什么改。不许做着做着悄悄把标准放宽。");
					const r = amendCriteria(state, params.what, params.why, (params.criteria ?? []) as Criterion[]);
					if (!r.ok) return fail(r.error);
					return done(`✏️ 验收标准已修改并记录:${params.what}`);
				}
				case "set_verify_command": {
					if (!params.verifyCommand?.length) return fail("set_verify_command 需要 verifyCommand 数组,如 [\"node\",\"test.js\"]。");
					if (!params.why) return fail("换验证命令要写原因(why)。");
					const r = updateVerifyCommand(state, params.verifyCommand, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🔧 验证命令已更换并记录:${params.verifyCommand.join(" ")}`);
				}
				case "abandon_goal": {
					if (!params.why) return fail("作废 goal 必须给理由(why)——作废是合法决定,但必须显式。");
					const r = abandonGoal(state, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🗑️ goal 已作废:${params.why}\n记录保留在 .loop-coding/todo/ 里。`);
				}
				case "add_todos": {
					if (!params.todos?.length) return fail("add_todos 需要 todos 数组。");
					const items = params.todos.map((entry) =>
						typeof entry === "string" ? { text: entry, rework: params.rework } : { ...entry, rework: params.rework },
					);
					const r = addTodos(state, items);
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
					// Branch mode: a step is a commit unit. We remind — never commit
					// for the user; the message is theirs to write.
					const st = await gitStatus(gitExec, ctx.cwd);
					const decision = branchModeCommitHint(state, st.dirty);
					const hint = decision ? `\n💡 ${decision}` : "";
					return done(`✅ 步骤 #${params.id} 完成。${hint}`);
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
					// Branch mode discipline: verification must pin a committed,
					// reproducible state — uncommitted changes make "what was
					// verified" unknowable. The user commits; we never do it for them.
					let gitHead: string | undefined;
					if (goal.branchMode) {
						const st = await gitStatus(gitExec, ctx.cwd);
						if (!st.isRepo) return fail("分支模式的 goal 但当前目录不在 git 仓库里。");
						if (st.branch !== goal.branchName) {
							return fail(`当前不在目标分支上(在 ${st.branch ?? "分离头"},应在 ${goal.branchName})——切回去再验证,别在错的代码上验收。`);
						}
						if (st.dirty) {
							return fail("工作区还有没提交的改动——分支模式下,验证必须针对提交过的确定状态。先 git commit(提交信息你自己写),再跑 verify。");
						}
						gitHead = st.head ?? undefined;
					}
					// pi.exec spawns without a shell — on Windows, npm/yarn/pnpm are
					// .cmd wrapper scripts that plain spawn cannot execute. Run those
					// through cmd.exe; real executables stay direct. If the direct
					// spawn still fails with ENOENT and the output mentions spawn,
					// report a hint instead of a confusing bare failure.
					const rawCommand = goal.verifyCommand;
					const needsShell = process.platform === "win32" && /^(npm|npx|yarn|pnpm|bun)$/i.test(rawCommand[0]);
					const finalCommand = needsShell ? ["cmd.exe", "/c", ...rawCommand] : rawCommand;
					const [cmd, ...args] = finalCommand;
					const result = await pi.exec(cmd, args, { signal, timeout: 300_000, cwd: ctx.cwd });
					const output = `${result.stdout}\n${result.stderr}`.trim();
					const tail = output.slice(-4000);
					const ev = recordEvidence(state, {
						command: finalCommand,
						gitHead,
						exitCode: result.code,
						outputTail: tail,
						truncated: result.truncated,
						killed: result.killed,
					});
					if (result.code === 0) {
						const hashNote = gitHead ? `,代码状态 ${gitHead.slice(0, 8)}` : "";
						return done(
							`✅ verify 通过(exit 0,验证记录 #${ev.id}${hashNote})。\n` +
								`⚠️ 从现在起只要再改任何文件,这次验证就作废,交付前必须重跑。\n输出尾部:\n${tail.slice(-800)}`,
						);
					}
					const circuit = state.circuitFailures >= 2 ? `\n🚨 同一个错误已经连续出现 ${state.circuitFailures} 次——别再原样重试了,换个思路,或者问用户。` : "";
					return done(`❌ verify 失败(exit ${result.code},证据 #${ev.id})。失败输出尾部:\n${tail.slice(-1200)}${circuit}`);
				}
				case "review": {
					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("没有 active goal 可审查。");
					if (!goal.criteria.some((c) => c.kind === "review")) return fail("这个 goal 没有 [review] 类标准,不需要隔离审查。");
					state.phase = "review";
					const { runReviewer, parseVerdict } = await import("./review/reviewer.ts");
					// Branch mode: the reviewer has no bash, so we compute the
					// PR diff ourselves and hand it over — review judges the diff,
					// not the whole repository.
					let diffContext: { baseBranch: string; branchName: string; diffText: string } | undefined;
					if (goal.branchMode && goal.branchName && goal.baseBranch) {
						const mb = await mergeBase(gitExec, ctx.cwd, goal.baseBranch);
						const range = `${mb ?? goal.baseBranch}...HEAD`;
						const diff = await gitExec("git", ["diff", range], ctx.cwd);
						const stat = await gitExec("git", ["diff", "--stat", range], ctx.cwd);
						const diffText = (stat.stdout + "\n" + diff.stdout).slice(0, 8000) || "(diff 为空——分支上还没有提交,审查没有对象)";
						diffContext = { baseBranch: goal.baseBranch, branchName: goal.branchName, diffText };
					}
					// Inherit the HOST session's model — hard-learned: without this
					// the reviewer subprocess falls to the global default model,
					// whose auth may be broken, producing zero review output.
					// ctx.model is a pi-ai Model; provider/id is the --model syntax.
					const hostModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : process.env.PI_MODEL;
					const { output, ok: spawnOk } = await runReviewer(pi, goal, ctx.cwd, hostModel, diffContext);
					const verdict = parseVerdict(output, goal);
					recordReview(state, {
						goalId: goal.id,
						mutationSeq: state.mutationSeq,
						at: new Date().toISOString(),
						passed: verdict.passed,
						perCriterion: verdict.perCriterion,
						rawTail: verdict.rawTail,
						unreliable: verdict.unreliable || !spawnOk,
					});
					if (verdict.unreliable || !spawnOk) {
						return done(`⚠️ review 跑完了但输出无法解析,不能作数(审查员没按格式输出)。\n原始输出尾部:\n${verdict.rawTail.slice(-600)}`);
					}
					if (verdict.passed) {
						return done(`✅ review 通过。注意:此后任何文件修改都会让本次 review 过期。`);
					}
					const notes = verdict.perCriterion.filter((p) => p.verdict === "fail").map((p) => `  ${p.n}. ${p.note}`).join("\n");
					return done(`❌ review 未通过,问题:\n${notes}\n修复后需要重新 verify 并重新 review。\n审查员输出尾部(诊断用):\n${verdict.rawTail.slice(-500)}`);
				}
				case "reconcile": {
					const report = reconcileGoal(state, { humanConfirmed: [] });
					const lines = report.criteriaResults.map((r) => {
						const icon = r.verdict === "pass" ? "✅" : r.verdict === "fail" ? "❌" : "❓";
						return `${icon} ${r.n}. [${r.kind}] ${r.text} —— ${r.detail}`;
					});
					const downgrades = (state.goal?.amendments ?? []).filter((a) => a.downgrade);
					if (downgrades.length) {
						lines.push("\n⚠️⚠️ 验收标准被降级过——关闭时必须在报告里向用户明说:");
						for (const a of downgrades) lines.push(`  ⚠️ ${a.what}(原因:${a.why})`);
					}
					lines.push(report.canClose ? "\n🎉 验收全部通过,可以 close_goal。" : `\n⛔ 还不能结束:\n${report.blockers.map((b) => `- ${b}`).join("\n")}`);
					return done(`📊 验收核对:\n${lines.join("\n")}`);
				}
				case "close_goal": {
					// Human criteria: only the user can confirm them — the model
					// must never self-confirm. Interactive: ask the user now, once,
					// per criterion. Non-interactive: they stay unconfirmed, which
					// blocks closure and surfaces honestly in the report.
					const humanConfirmed: number[] = [];
					const hollowNotes: string[] = [];
					const goal0 = state.goal;
					if (goal0 && ctx.hasUI) {
						for (const c of goal0.criteria.filter((c) => c.kind === "human")) {
							// Presence proof via nonce recitation: mindless automation
							// cannot answer what it cannot see. Timing kept as an
							// auxiliary signal (instant correct answers are suspect
							// but not disqualifying — the nonce is the proof).
							const nonce = makeNonce();
							const input = await ctx.ui.input(
								`人审·标准 ${c.n}:${c.text} —— 确认满足就输入数字 ${nonce}`,
								`输入 ${nonce} 表示确认;别的或留空视为未确认`,
							);
							const outcome = judgeNonceAnswer(input, nonce);
							if (outcome.confirmed) humanConfirmed.push(c.n);
							if (outcome.wrongAnswer) {
								logNonceFailure(state, c.n, input ?? "");
								hollowNotes.push(`标准 ${c.n} 的 nonce 挑战答错了(不像人在操作)——不算数,已存档`);
							}
						}
					}
					const report = reconcileGoal(state, { humanConfirmed });
					if (!report.canClose) {
						const hollowPart = hollowNotes.length ? `\n空心确认记录:\n${hollowNotes.map((h) => `- ${h}`).join("\n")}\n` : "\n";
						return fail(`验收没全过,不能关闭:\n${report.blockers.map((b) => `- ${b}`).join("\n")}${hollowPart}先解决这些问题,再 close_goal。`);
					}
					const r = closeGoal(state);
					if (!r.ok) return fail(r.error);
					const downgrades = (state.goal?.amendments ?? []).filter((a) => a.downgrade);
					const downgradeNotice = downgrades.length
						? `\n\n⚠️⚠️ 必须在给用户的最终报告里声明:验收标准在执行中被降级过 ${downgrades.length} 次:\n` +
							downgrades.map((a) => `- ${a.what}(原因:${a.why})`).join("\n")
						: "";
					return done(`🎉 goal「${state.goal?.title}」完成,记录已存档。${downgradeNotice}`);
				}
				case "get_status": {
					const goal = state.goal;
					if (!goal) return done("当前无 goal。create_goal 开始。");
					const todos = state.todos
						.filter((t) => t.goalId === goal.id)
						.map((t) => `${t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐"} #${t.id} ${t.text}${t.voidReason ? `(作废:${t.voidReason})` : ""}`);
					return done(
						`🎯 goal #${goal.id}「${goal.title}」[${goal.status}] phase=${state.phase}\n` +
							`验收标准:\n${goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`).join("\n")}\n` +
							`步骤:\n${todos.join("\n") || "  (无)"}\n` +
							`(内部计数:修改次数=${state.mutationSeq},连续失败=${state.circuitFailures})`,
					);
				}
			}
		},
	});

	pi.registerTool({
		name: "commit",
		label: "Commit",
		description: `提交代码到 git。提交信息直接传给 git,不经过 shell——多行文本、引号、井号、中文,怎么写都不会坏。
- message 必填,就是提交信息本身,不要用脚本拼字符串;
- files 可选:指定提交哪些文件;不指定则提交当前全部改动(git add -A 后提交);
- 成功后返回提交哈希和改动统计。
纪律:这个工具只在被显式调用时动手,绝不自动提交;提交信息由调用方负责写清楚。`,
		parameters: Type.Object({
			message: Type.String({ description: "提交信息,原样作为 git commit message,可含多行/引号/井号/中文" }),
			files: Type.Optional(Type.Array(Type.String(), { description: "要提交的文件路径;省略则提交全部改动" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: `❌ ${error}` }], details: {}, isError: true });
			const r = await createCommit(gitExec, ctx.cwd, params.message ?? "", params.files);
			if (!r.ok) return fail(r.error ?? "提交失败");
			return {
				content: [{ type: "text" as const, text: `✅ 已提交 ${r.hash} —— ${r.statLine}\n分支:${r.branch ?? "detached"}` }],
				details: { hash: r.hash },
			};
		},
	});

	// -----------------------------------------------------------------------
	// Intent declaration — read/bash/edit/write shadowed with required `i`
	// -----------------------------------------------------------------------

	// Intent on screen: insert one dim line above whatever the rest of the
	// renderer chain draws (built-in rendering included, untouched). This is
	// pi's designated seam for exactly this — renderers live in the chain,
	// not in tool definitions.
	pi.registerToolRenderer(intentRendererResolver);
	pi.registerToolRenderer(loopToolRendererResolver);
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
		// Plain-speech rule — short and fixed, so it rides the cache-friendly
		// section diff for free. The gate is the hard part; this is the cheap
		// first layer that keeps most jargon from being typed at all.
		// Plain-speech rule, user-redesigned: the static part stays tiny — a
		// principle, not the word list. The list itself is data (speech/lint.ts)
		// the scanner already uses; words get named here only after actual use,
		// collected by the message_end memo below. No offense, zero cost.
		sections["loop-coding-speech"] = composeSpeechPrompt([...jargonMemo]);
		// Editing discipline — prevention layer only (user decision: no hard
		// interception). Edit tool batches multiple disjoint changes in one call;
		// scripts through bash are read-only by rule. Both texts stay short and
		// fixed so they ride the cache-friendly section diff.
		sections["loop-coding-editing"] =
			"<editing>\n" +
			"改文件只用 edit 和 write 两个工具。edit 一次调用可以改多处不相邻的地方,不需要写脚本批量改。" +
			"bash 里跑的脚本(python、node、powershell)只许读和算,不许写文件——写的活全走 edit/write,让用户看得见每一笔。\n" +
			"</editing>";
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

	// Cache discipline (pi diffs sections and patches only what changed):
	// - static content (frozen goal contract) lives in its own section —
	//   written once per goal, cache-hit for the goal's whole lifetime;
	// - volatile content (current step, pending list) lives in a separate,
	//   tiny section — it changes per step transition, never per turn;
	// - high-frequency volatile values (mutationSeq, counters, timestamps)
	//   are BANNED from system prompt sections; they belong in tool results,
	//   which are re-sent anyway.
	pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions?.sections as Record<string, string> | undefined;
		if (!sections) return undefined;
		const goal = state?.goal;
		if (!goal || goal.status !== "active") {
			delete sections["loop-coding-goal"];
			delete sections["loop-coding-progress"];
			return undefined;
		}
		// Static per goal: the frozen contract. Never re-patched unless amended.
		sections["loop-coding-goal"] = [
			`<loop-goal id="${goal.id}">`,
			`目标:${goal.title}`,
			`需求:${goal.requirement}`,
			`验收标准(已冻结,要改必须写明原因):`,
			...goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`),
			`</loop-goal>`,
		].join("\n");
		// Volatile per step: a few lines at most.
		const current = state.todos.find((t) => t.status === "in_progress");
		const pending = state.todos.filter((t) => t.status === "pending");
		sections["loop-coding-progress"] = [
			current ? `当前在做:#${current.id} ${current.text}` : "当前没有进行中的步骤",
			pending.length ? `还没做:${pending.map((t) => `#${t.id}`).join(",")}` : "没有待办步骤了",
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
	let settleNudges = initialSettleNudge();
	let jargonNudges = initialSettleNudge();
	let jargonHitTotal = 0;
	// Words the assistant actually used, collected at message_end. The memo
	// feeds the dynamic prompt warning — words get named only after real use.
	const jargonMemo = new Set<string>();
	// Session-scoped: deliberately NOT reset on agent_start — resetting per
	// run is what made identical nudges resurrect every turn.
	let noGoalNudgeCount = 0;
	pi.on("agent_start", async () => {
		nudgesThisRun = 0;
	});

	pi.on("message_end", async (event) => {
		const msg = event.message as { role?: string; content?: unknown };
		if (msg?.role !== "assistant") return undefined;
		const speech = collectAssistantSpeech([msg]);
		if (!speech) return undefined;
		for (const hit of scanJargon(speech)) jargonMemo.add(hit.word);
		return undefined;
	});

	pi.on("agent_before_settle", async (event) => {
		// Case 0: plain-speech gate. What the assistant just said is scanned;
		// jargon bounces the turn back for a restatement. Same discipline as
		// the goal gate: at most twice per distinct offense, then silence —
		// nagging is noise, and noise trains ignoring. The original words
		// stay in the transcript (they were already streamed); the correction
		// follows, and the count lands in the ledger.
		const speech = collectAssistantSpeech((event.context?.contextMessages ?? []) as Array<{ role?: string; content?: unknown }>);
		const hits = speech ? scanJargon(speech) : [];
		if (hits.length > 0) {
			jargonHitTotal += hits.length;
			const signature = `jargon:${hits.map((h) => h.word).sort().join(",")}`;
			const decision = decideSettleNudge(jargonNudges, signature);
			jargonNudges = decision.next;
			if (decision.fire) {
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "loop-coding-speech-gate",
							content: `[loop-coding] ${composeJargonNudge(hits)}`,
							display: false,
							details: jargonLedgerDetails(hits, jargonHitTotal),
						},
					],
					continue: true,
				};
			}
		}

		const goal = state?.goal;

		// Case 1: active goal that hasn't been reconciled closed.
		if (goal?.status === "active") {
			const report = reconcileGoal(state, { humanConfirmed: [] });
			if (!report.canClose) {
				const signature = report.blockers.join("|");
				const decision = decideSettleNudge(settleNudges, signature);
				settleNudges = decision.next;
				if (!decision.fire) return undefined; // said twice already — user owns the clock now
				const blockersText = report.blockers.map((b) => `- ${b}`).join("\n");
				const content =
					decision.count === 1
						? `[loop-coding] 还不能结束:goal「${goal.title}」没有验收完:\n` +
							blockersText +
							`\n你只有三个选择:\n` +
							`1. 把缺的补上:跑 verify,然后 reconcile 核对,最后 close_goal;\n` +
							`2. 放弃这个 goal:abandon_goal 并写明原因——放弃是允许的,悄悄不算完是不允许的;\n` +
							`3. 告诉用户你卡在哪,让用户决定怎么办。`
						: `[loop-coding] 最后一次提醒:goal「${goal.title}」还没验收完,卡点没变:\n` +
							blockersText +
							`\n我催不动了——同样的原因催第三次就是噪音。从现在起这个 goal 就这么开着,` +
							`由你决定什么时候解决;账本跨会话存活,什么时候回来都接得上。` +
							`如果卡点变了我会重新提醒。`;
				return {
					entries: [
						...event.entries,
						{
							type: "custom_message" as const,
							customType: "loop-coding-settle-gate",
							content,
							display: false,
						},
					],
					continue: true,
				};
			}
			return undefined;
		}

		// Case 2: mutations happened but no goal was ever created — the model
		// did unstructured work entirely outside the loop. Session-scoped,
		// escalating, never verbatim-repeating (habituation: identical text
		// the second time is noise, and noise trains ignoring).
		const decision = decideNoGoalNudge({
			hasGoal: !!goal,
			mutationSeq: state.mutationSeq,
			nudgeCount: noGoalNudgeCount,
		});
		if (decision.fire) {
			noGoalNudgeCount = decision.count;
			return {
				entries: [
					...event.entries,
					{
						type: "custom_message" as const,
						customType: "loop-coding-settle-gate",
						content: decision.text,
						display: false,
					},
				],
				continue: false as const,
			};
		}
		return undefined;
	});

	// -----------------------------------------------------------------------
	// Compaction guard — machine-spliced, not model-instructed
	// -----------------------------------------------------------------------
	// Verified in pi source: SessionBeforeCompactResult has only `cancel` and
	// `compaction` — there is NO channel to modify summarizer instructions.
	// So instead of asking the model to preserve things (pleading), we let pi
	// summarize however it likes, then splices the must-survive-verbatim facts
	// into the summary ourselves (mechanism). Facts the model can't be trusted
	// to keep precise: criteria wording, void reasons, verify outcomes.

	pi.on("session_before_compact", async (event) => {
		const goal = state?.goal;
		if (!goal || goal.status === "draft") return undefined; // nothing at stake
		const todos = state.todos.filter((t) => t.goalId === goal.id);
		const ledgerLines = todos.map((t) => {
			const mark =
				t.status === "completed" ? "完成" : t.status === "in_progress" ? "在做" : t.status === "voided" ? `作废(原因:${t.voidReason})` : "待办";
			return `#${t.id} ${t.text} —— ${mark}`;
		});
		const verifyLines = state.evidence
			.filter((e) => e.goalId === goal.id)
			.map((e) => `第 ${e.id} 次验证:exit ${e.exitCode}${e.exitCode !== 0 ? `,失败输出尾部:${e.outputTail.slice(-300)}` : ""}`)
			.join("\n");
		const verbatimBlock = [
			"--- loop-coding 账本(机器拼接,压缩后原样保留的事实,不许当普通摘要内容改写) ---",
			`【目标】${goal.title}(状态:${goal.status})`,
			`【需求重述】${goal.requirement}`,
			"【验收标准(逐字)】",
			...goal.criteria.map((c) => `${c.n}. [${c.kind}] ${c.text}`),
			...(goal.amendments.length
				? [`【标准修改记录】${goal.amendments.map((a) => `${a.what}(原因:${a.why})`).join(";")}`]
				: []),
			"【步骤账本】",
			...ledgerLines,
			verifyLines ? `【验证记录】\n${verifyLines}` : "【验证记录】还没有跑过验证",
			`【内部计数】文件修改次数=${state.mutationSeq}`,
			"--- loop-coding 账本结束 ---",
		].join("\n");

		pendingVerbatimBlock = verbatimBlock;
		return undefined;
	});

	let pendingVerbatimBlock: string | undefined;

	// Deliver the stash at the first run after compaction as a hidden context
	// message — the documented channel the model actually sees (plain custom
	// entries are state archives, not context). One-shot.
	pi.on("before_agent_start", async (event) => {
		if (!pendingVerbatimBlock) return undefined;
		const block = pendingVerbatimBlock;
		pendingVerbatimBlock = undefined;
		return {
			message: {
				customType: "loop-coding-post-compact",
				content: `上下文刚被压缩过。以下是压缩前机器保存的账本事实,原样未经过摘要改写,以此为准继续工作:\n\n${block}`,
				display: false,
			},
		};
	});

	// -----------------------------------------------------------------------
	// Interruption return — cheap reorientation, never forced
	// -----------------------------------------------------------------------
	// Rationale: the goal contract is already re-anchored every turn via
	// sections, so drift protection exists by default. What this adds is one
	// explicit nudge in exactly one situation: a user turn ended with the
	// model producing NO tool calls at all (pure chat), while a step sits
	// in_progress — the classic shape of "user interrupted, model never came
	// back". One nudge, once per interruption, then silence: deviation must
	// be explicit, but we never push the model around.

	let awaitingReturn = false;

	pi.on("before_agent_start", async (event) => {
		if ((event as { messageType?: string }).messageType !== "user") return undefined;
		const goal = state?.goal;
		if (!goal || goal.status !== "active") return undefined;
		if (!state.todos.some((t) => t.status === "in_progress")) return undefined;
		awaitingReturn = true;
		return undefined;
	});

	pi.on("turn_end", async (event) => {
		if (!awaitingReturn) return undefined;
		awaitingReturn = false;
		// If the model used any tool this turn, it's still working — no nudge.
		if ((event as { toolResults?: unknown[] }).toolResults?.length) return undefined;
		const current = state.todos.find((t) => t.status === "in_progress");
		if (!current) return undefined;
		return {
			entries: [
				...((event as { entries?: unknown[] }).entries ?? []),
				{
					type: "custom_message" as const,
					customType: "loop-coding-return",
					content:
						`[loop-coding 提醒] 步骤 #${current.id}「${current.text}」还在进行中。` +
						`如果用户的插话已经处理完,请回到这个步骤继续;` +
						`如果用户明确要你改做别的,先处理 goal(完成、作废或修改),再开始新工作。`,
					display: false,
				},
			],
		} as never;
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
				`修改次数=${state.mutationSeq} 验证记录数=${state.evidence.length}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
