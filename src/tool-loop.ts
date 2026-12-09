/**
 * tool-loop.ts — the loop tool: single entry, the protocol manual lives in
 * its description. Every state-changing action goes through the store's
 * policy functions; this file is the adapter between pi's tool API and them.
 */

import { Type } from "typebox";
import type { Runtime } from "./runtime.ts";
import {
	abandonGoal,
	activateGoal,
	addTodos,
	amendCriteria,
	addAcceptanceItems,
	closeAcceptanceGoal,
	closeGoal,
	completeTodo,
	createGoal,
	exploreGate,
	handOffAcceptance,
	normalizeCriteria,
	reconcileGoal,
	resetAcceptanceItem,
	recordReview,
	registerAction,
	recordEvidence,
	startTodo,
	updateVerifyCommand,
	validateAcceptanceItems,
	voidTodo,
	branchModeCommitHint,
	validateActivation,
	type CriterionInput,
} from "./state/store.ts";
import type { Criterion } from "./state/types.ts";
import { projectToFile } from "./persist/projection.ts";
import { createBranch, gitStatus, goalBranchName, mergeBase } from "./state/git.ts";
import { composeInputRefusal, scanJargonFields } from "./speech/lint.ts";

const CriterionSchema = Type.Object({
	n: Type.Number({ description: "stable ordinal, starts at 1" }),
	kind: Type.Union([Type.Literal("machine"), Type.Literal("review"), Type.Literal("human")], {
		description: "how verified: machine=verify command exit code; review=isolated reviewer; human=only the user can judge",
	}),
	text: Type.String({ description: "acceptance criterion in plain words" }),
	proof: Type.Optional(Type.String({ description: "machine-kind optional: named-test substring the verify output must contain" })),
});

export function registerLoopTool(rt: Runtime) {
	rt.pi.registerTool({
		name: "loop",
		label: "Loop",
		description: `Work-process ledger tool. The rules: set a goal first (what to do, what counts as done), break it into steps, do them one at a time, verify when done, and only close when every acceptance criterion passes.
- Only one active goal at a time; to switch, finish or abandon the current one first;
- Steps (todos) must belong to a goal; only one in progress at a time;
- Saying it's done means nothing: run verify, and only a pass counts;
- Any file edit after a passing verify voids it — you must re-run;
- Abandoning a goal or amending criteria is fine, but you must write down why — silent changes are the one illegal act.`,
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
					Type.Literal("reset_acceptance"),
					Type.Literal("get_status"),
				] as const,
				{ description: "action type" },
			),
			title: Type.Optional(Type.String({ description: "goal title (create_goal)" })),
			requirement: Type.Optional(
				Type.String({ description: "restated requirement: what the user actually wants, in the user's own words (create_goal)" }),
			),
			understood: Type.Optional(
				Type.String({
					description:
						"your restatement of what the user wants, shown to the user for confirmation before the goal exists (create_goal)",
				}),
			),
			notDoing: Type.Optional(
				Type.String({
					description: "what this goal explicitly does NOT do — the scope fence the user can veto (create_goal)",
				}),
			),
			kind: Type.Optional(
				Type.Union([Type.Literal("development"), Type.Literal("acceptance")], {
					description:
						"goal kind (create_goal): development = the model closes it on code evidence; acceptance = the user tries each todo and gives the verdict",
				}),
			),
			criteria: Type.Optional(
				Type.Array(Type.Union([Type.String(), CriterionSchema]), {
					description:
						"3-7 acceptance criteria. Bare text is enough — the plugin fills the ordinal and marks it machine; pass an object only for a review criterion (activate_goal/amend_criteria)",
				}),
			),
			acceptance: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"acceptance items handed to the user at close_goal (development goals): what the user should try, each as «动作 → 预期»",
				}),
			),
			target: Type.Optional(
				Type.Union([Type.Literal("development"), Type.Literal("acceptance")], {
					description:
						"which goal to close (close_goal): development = the model's, on code evidence; acceptance = the user's inbox, only after every step has a verdict. Default development.",
				}),
			),
			verifyCommand: Type.Optional(
				Type.Array(Type.String(), { description: 'verify command as argv array, e.g. ["npm","test"] (activate_goal)' }),
			),
			branchMode: Type.Optional(
				Type.Boolean({
					description:
						"branch mode: one goal one branch, review is PR-scoped. DEFAULT ON — pass false only for light work or non-git directories (activate_goal)",
				}),
			),
			what: Type.Optional(Type.String({ description: "what the amendment changes (amend_criteria)" })),
			why: Type.Optional(
				Type.String({ description: "the reason — required when abandoning or amending, silent changes are illegal" }),
			),
			todos: Type.Optional(
				Type.Array(
					Type.Union([
						Type.String(),
						Type.Object({
							text: Type.String({ description: "step text" }),
							activeForm: Type.Optional(Type.String({ description: "in-progress display text, e.g. 'writing the tests'" })),
							description: Type.Optional(Type.String({ description: "detailed explanation" })),
							blockedBy: Type.Optional(
								Type.Array(Type.Number(), {
									description:
										"prerequisite step ids — this step can't start before they complete. Cannot reference same-batch steps",
								}),
							),
						}),
					]),
					{
						description:
							"step list (add_todos): plain strings for simple steps, objects when you need dependencies or display text",
					},
				),
			),
			rework: Type.Optional(Type.Boolean({ description: "whether these are rework additions (add_todos)" })),
			id: Type.Optional(Type.Number({ description: "todo id (start/complete/void)" })),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const state = rt.state;
			const fail = (error: string) => ({
				content: [{ type: "text" as const, text: `❌ ${error}` }],
				details: state,
			});
			const done = (text: string) => {
				rt.persist();
				projectToFile(rt.state, ctx.cwd).catch(() => {});
				rt.updateWidget(ctx);
				return { content: [{ type: "text" as const, text }], details: state };
			};

			// Explore mode is READ-ONLY. Not just create_goal: every action that
			// changes state is refused while a discussion is open. get_status is
			// the one exception — the model may look at what exists. The user
			// closes the discussion with /loop-explore; that is the confirmation,
			// not a field the model fills in itself.
			if (state.exploring && params.action !== "get_status") {
				return fail(
					`还在探索模式（话题：${state.exploring.topic}）—— 这个阶段只讨论、只看状态，不改任何东西。讨论完由用户敲 /loop-explore 退出。`,
				);
			}

			switch (params.action) {
				case "create_goal": {
					if (!params.title || !params.requirement) return fail("create_goal 需要 title 和 requirement（复述的需求）。");
					// Explore mode: the user opened a discussion and no goal may be
					// created until the conclusions are written down. «我理解你要的是»
					// and «这次不做» are the conclusions — can't say them, haven't
					// finished discussing.
					if (state.exploring) {
						const refusal = exploreGate(state.exploring, params.understood, params.notDoing);
						if (refusal) return fail(refusal);
					}
					const goalLint = scanJargonFields([
						["title", params.title],
						["requirement", params.requirement],
						...(params.understood ? ([["understood", params.understood]] as [string, string][]) : []),
						...(params.notDoing ? ([["notDoing", params.notDoing]] as [string, string][]) : []),
					]);
					if (goalLint.length > 0) return fail(composeInputRefusal(goalLint));
					const kind = params.kind === "acceptance" ? "acceptance" : "development";
					if (kind === "acceptance") {
						// The acceptance goal is born with its trial list: a goal whose
						// steps are verdicts is empty without them.
						if (!params.todos?.length) {
							return fail("验收目标要先给试做清单 —— todos 每条写成「动作 → 预期」。");
						}
						const itemCheck = validateAcceptanceItems(
							params.todos.map((entry) => (typeof entry === "string" ? entry : entry.text)),
						);
						if (!itemCheck.ok) return fail(itemCheck.error);
					}
					const r = createGoal(state, params.title, params.requirement, kind);
					if ("error" in r) return fail(r.error);
					// The goal exists — the discussion is over, exploration ends with it.
					state.exploring = undefined;
					if (kind === "acceptance") {
						const items = (params.todos ?? []).map((entry) => (typeof entry === "string" ? entry : entry.text));
						const add = addAcceptanceItems(state, items);
						if (!add.ok) return fail(add.error);
						return done(`🧪 验收目标 #${r.goal.id} 建好了，${items.length} 条。用户逐条用 /loop-pass 或 /loop-fail 判定。`);
					}
					return done(
						`📋 目标草稿 #${r.goal.id} 建好了：「${r.goal.title}」\n下一步：需要的话先侦察或问用户，然后 activate_goal 冻结验收标准。`,
					);
				}
				case "activate_goal": {
					// Check everything BEFORE any side effect. A refused activation
					// used to leave a branch behind and a goal already frozen into
					// active — no longer activatable, no steps attached.
					const criteria = normalizeCriteria((params.criteria ?? []) as CriterionInput[]);
					const precheck = validateActivation(state, criteria, params.verifyCommand);
					if (!precheck.ok) return fail(precheck.error);
					const critLint = scanJargonFields(criteria.map((c) => [`criterion ${c.n}`, c.text] as [string, string]));
					if (critLint.length > 0) return fail(composeInputRefusal(critLint));
					if (!params.todos?.length) {
						return fail(
							"激活要带上第一批步骤 —— activate_goal 时传 todos，之后可以用 add_todos 加。没有计划的 goal 不算计划。",
						);
					}
					const todoLintA = scanJargonFields(
						params.todos.map(
							(entry, i) => [`todo ${i + 1}`, typeof entry === "string" ? entry : entry.text] as [string, string],
						),
					);
					if (todoLintA.length > 0) return fail(composeInputRefusal(todoLintA));

					// Branch mode is ON BY DEFAULT — user ruling: the whole point of
					// solidifying habits into process is that memory can't drop them.
					// Create the goal's branch BEFORE freezing — the branch is part of
					// the contract. Plugin creates branches but never commits/pushes/
					// merges; those belong to the user. Explicit branchMode: false is
					// the opt-out for light work or non-git directories.
					let branchOpts: { branchMode?: boolean; branchName?: string; baseBranch?: string } | undefined;
					let branchSkippedReason: string | undefined;
					if (params.branchMode !== false) {
						const st = await gitStatus(rt.gitExec, ctx.cwd);
						if (!st.isRepo) {
							// Not a failure — branching is impossible here, not unwanted.
							// Skip but SAY it; silent fallback is the one illegal move.
							branchSkippedReason = "不是 git 仓库 —— 跳过分支模式";
						} else if (st.dirty) {
							return fail("工作区有未提交的改动 —— 分支模式要求干净开始，先提交或 stash 再激活。");
						} else {
							const goalId = state.goal?.id ?? state.nextGoalId;
							const branchName = goalBranchName(goalId, state.goal?.title ?? "goal");
							const createErr = await createBranch(rt.gitExec, ctx.cwd, branchName);
							if (createErr) return fail(createErr);
							branchOpts = { branchMode: true, branchName, baseBranch: st.branch ?? "main" };
						}
					}
					const r = activateGoal(state, criteria, params.verifyCommand, branchOpts);
					if (!r.ok) return fail(r.error);
					const addR = addTodos(
						state,
						params.todos.map((entry) => (typeof entry === "string" ? { text: entry } : { ...entry })),
					);
					if (!addR.ok) return fail(addR.error);
					const branchLine = branchOpts
						? `\n分支模式：在 ${branchOpts.branchName} 上（基于 ${branchOpts.baseBranch}）。每完成一步提交一次，合并回主干由用户做。`
						: branchSkippedReason
							? `\n分支模式：${branchSkippedReason}。`
							: "\n分支模式：关（显式关闭）—— 直接在当前分支上改。";
					return done(
						`🎯 目标已激活，验收标准冻结（${state.goal?.criteria.length} 条），计划了 ${params.todos.length} 步。${branchLine}\n下一步：start_todo 第一步。`,
					);
				}
				case "amend_criteria": {
					if (!params.what || !params.why)
						return fail("改验收标准要同时说清：改了什么、为什么。悄悄放宽标准正是这个机制要防的。");
					const r = amendCriteria(state, params.what, params.why, (params.criteria ?? []) as Criterion[]);
					if (!r.ok) return fail(r.error);
					return done(`✏️ 验收标准已改并记录：${params.what}`);
				}
				case "set_verify_command": {
					if (!params.verifyCommand?.length) return fail('set_verify_command 需要 verifyCommand 数组，比如 ["node","test.js"]。');
					if (!params.why) return fail("换验证命令要写理由（why）。");
					const r = updateVerifyCommand(state, params.verifyCommand, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🔧 验证命令已换并记录：${params.verifyCommand.join(" ")}`);
				}
				case "abandon_goal": {
					if (!params.why) return fail("放弃目标要写理由（why）—— 放弃是合法决定，但必须写明。");
					const r = abandonGoal(state, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🗑️ 目标已放弃：${params.why}\n记录留在 .loop-coding/todo/。`);
				}
				case "add_todos": {
					if (!params.todos?.length) return fail("add_todos 需要 todos 数组。");
					const todoLint = scanJargonFields(
						params.todos.map(
							(entry, i) => [`todo ${i + 1}`, typeof entry === "string" ? entry : entry.text] as [string, string],
						),
					);
					if (todoLint.length > 0) return fail(composeInputRefusal(todoLint));
					const items = params.todos.map((entry) =>
						typeof entry === "string" ? { text: entry, rework: params.rework } : { ...entry, rework: params.rework },
					);
					const r = addTodos(state, items);
					if (!r.ok) return fail(r.error);
					return done(`📝 加了 ${params.todos.length} 步${params.rework ? "（返工）" : ""}。start_todo 第一步。`);
				}
				case "start_todo": {
					const r = startTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`▶ 步骤 #${params.id} 开始。`);
				}
				case "complete_todo": {
					const r = completeTodo(state, params.id ?? -1, "model");
					if (!r.ok) return fail(r.error);
					// Branch mode: a step is a commit unit. We remind — never commit
					// for the user; the message is theirs to write.
					const st = await gitStatus(rt.gitExec, ctx.cwd);
					const decision = branchModeCommitHint(state, st.dirty);
					const hint = decision ? `\n💡 ${decision}` : "";
					// No report here: the todo already says what the step was for.
					// Completion is the record.
					return done(`✅ 步骤 #${params.id} 完成。${hint}`);
				}
				case "void_todo": {
					if (!params.why) return fail("作废步骤要写理由（why）。");
					const r = voidTodo(state, params.id ?? -1, params.why, "model");
					if (!r.ok) return fail(r.error);
					return done(`〜 步骤 #${params.id} 已作废：${params.why}`);
				}
				case "verify": {
					const goal = state.goal;
					if (!goal?.verifyCommand?.length) return fail("这个 goal 没有验证命令 —— activate_goal 时应该给 verifyCommand。");
					// Branch mode discipline: verification must pin a committed,
					// reproducible state — uncommitted changes make "what was
					// verified" unknowable. The user commits; we never do it for them.
					let gitHead: string | undefined;
					if (goal.branchMode) {
						const st = await gitStatus(rt.gitExec, ctx.cwd);
						if (!st.isRepo) return fail("分支模式的 goal，但当前目录不在 git 仓库里。");
						if (st.branch !== goal.branchName) {
							return fail(
								`不在目标分支上（现在在 ${st.branch ?? "detached HEAD"}，应该在 ${goal.branchName}）—— 切回去再验证，别验证错的代码。`,
							);
						}
						if (st.dirty) {
							return fail(
								"工作区有未提交的改动 —— 分支模式下验证必须对着已提交、可复现的状态。先提交（消息你来写），再跑验证。",
							);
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
					const result = await rt.pi.exec(cmd, args, { signal, timeout: 300_000, cwd: ctx.cwd });
					const output = `${result.stdout}\n${result.stderr}`.trim();
					const tail = output.slice(-4000);
					const ev = recordEvidence(
						state,
						{
							command: finalCommand,
							gitHead,
							exitCode: result.code,
							outputTail: tail,
							truncated: result.truncated,
							killed: result.killed,
						},
						output,
					);
					// verify ran the command — that is the step's work, even though
					// the call itself goes through the loop tool.
					registerAction(state);
					if (result.code === 0) {
						const hashNote = gitHead ? `，树在 ${gitHead.slice(0, 8)}` : "";
						return done(
							`✅ 验证通过（退出码 0，证据 #${ev.id}${hashNote}）。\n` +
								`⚠️ 之后任何文件改动都会作废这次验证 —— 交付前重跑。\n输出尾部：\n${tail.slice(-800)}`,
						);
					}
					const circuit =
						state.circuitFailures >= 2
							? `\n🚨 同一个失败连续出现 ${state.circuitFailures} 次 —— 别再用同样的办法重试，换个思路或者问用户。`
							: "";
					return done(`❌ 验证失败（退出码 ${result.code}，证据 #${ev.id}）。失败输出尾部：\n${tail.slice(-1200)}${circuit}`);
				}
				case "review": {
					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("没有激活的 goal 可以审查。");
					if (!goal.criteria.some((c) => c.kind === "review")) return fail("这个 goal 没有 [review] 标准 —— 不需要独立审查。");
					state.phase = "review";
					const { runReviewer, parseVerdict } = await import("./review/reviewer.ts");
					// Branch mode: the reviewer has no bash, so we compute the
					// PR diff ourselves and hand it over — review judges the diff,
					// not the whole repository.
					let diffContext: { baseBranch: string; branchName: string; diffText: string } | undefined;
					if (goal.branchMode && goal.branchName && goal.baseBranch) {
						const mb = await mergeBase(rt.gitExec, ctx.cwd, goal.baseBranch);
						const range = `${mb ?? goal.baseBranch}...HEAD`;
						const diff = await rt.gitExec("git", ["diff", range], ctx.cwd);
						const stat = await rt.gitExec("git", ["diff", "--stat", range], ctx.cwd);
						const diffText = (stat.stdout + "\n" + diff.stdout).slice(0, 8000) || "（空 diff —— 分支上还没有提交，没东西可审）";
						diffContext = { baseBranch: goal.baseBranch, branchName: goal.branchName, diffText };
					}
					// Inherit the HOST session's model — hard-learned: without this
					// the reviewer subprocess falls to the global default model,
					// whose auth may be broken, producing zero review output.
					// ctx.model is a pi-ai Model; provider/id is the --model syntax.
					const hostModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : process.env.PI_MODEL;
					const { output, ok: spawnOk } = await runReviewer(rt.pi, goal, ctx.cwd, hostModel, diffContext);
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
					// review ran the isolated reviewer — that is the step's work.
					registerAction(state);
					if (verdict.unreliable || !spawnOk) {
						return done(
							`⚠️ 审查跑了但输出解析不了 —— 不算数（审查者没按格式回答）。\n原始输出尾部：\n${verdict.rawTail.slice(-600)}`,
						);
					}
					if (verdict.passed) {
						return done(`✅ 审查通过。注意：之后任何文件改动都会作废这次审查。`);
					}
					const notes = verdict.perCriterion
						.filter((p) => p.verdict === "fail")
						.map((p) => `  ${p.n}. ${p.note}`)
						.join("\n");
					return done(
						`❌ 审查不通过，问题：\n${notes}\n改完再验证、再审查。\n审查者输出尾部（供诊断）：\n${verdict.rawTail.slice(-500)}`,
					);
				}
				case "reconcile": {
					const report = reconcileGoal(state, { humanConfirmed: [] });
					const lines = report.criteriaResults.map((r) => {
						const icon = r.verdict === "pass" ? "✅" : r.verdict === "fail" ? "❌" : "❓";
						return `${icon} ${r.n}. [${r.kind}] ${r.text} —— ${r.detail}`;
					});
					const downgrades = (state.goal?.amendments ?? []).filter((a) => a.downgrade);
					if (downgrades.length) {
						lines.push("\n⚠️⚠️ 验收标准被放宽过 —— 最终汇报必须告诉用户：");
						for (const a of downgrades) lines.push(`  ⚠️ ${a.what}（理由：${a.why}）`);
					}
					lines.push(
						report.canClose
							? "\n🎉 所有标准都通过 —— 可以 close_goal。"
							: `\n⛔ 还不能收工：\n${report.blockers.map((b) => `- ${b}`).join("\n")}`,
					);
					return done(`📊 验收对账：\n${lines.join("\n")}`);
				}
				case "close_goal": {
					// target picks which goal: the model's own development goal
					// (default) or the user's acceptance inbox. Acceptance needs an
					// explicit target because both can be open at the same time.
					const target = params.target === "acceptance" ? "acceptance" : "development";

					if (target === "acceptance") {
						const goal = state.acceptance;
						if (!goal || goal.status !== "active") return fail("没有激活的验收目标可以关。");
						const open = state.todos.filter(
							(t) => t.goalId === goal.id && (t.status === "pending" || t.status === "in_progress"),
						);
						if (open.length > 0) {
							return fail(
								`验收还有 ${open.length} 步没有结论 —— 用户对每条跑 /loop-pass <编号> 或 /loop-fail <编号> <理由>。`,
							);
						}
						const failed = state.todos.filter((t) => t.origin === "acceptance" && t.status === "voided");
						const r = closeAcceptanceGoal(state);
						if (!r.ok) return fail(r.error);
						const note = failed.length
							? `\n${failed.length} 步被打回 —— 开个开发目标去修：\n${failed.map((t) => `- #${t.id} ${t.text} —— ${t.voidReason}`).join("\n")}`
							: "\n验收步骤全部通过。";
						return done(`✅ 验收目标「${goal.title}」已关闭。${note}`);
					}

					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("没有激活的 goal 可以关。");

					// Development goals: the model closes them on code evidence.
					// A trial list is optional — a deletion or a pure refactor has
					// nothing for the user to try, and inventing items just to
					// satisfy a rule is worse than skipping them.
					const items = params.acceptance ?? [];
					if (items.length > 0) {
						const itemCheck = validateAcceptanceItems(items);
						if (!itemCheck.ok) return fail(itemCheck.error);
					}

					const report = reconcileGoal(state, { humanConfirmed: [] });
					if (!report.canClose) {
						return fail(`验收没完成，不能关：\n${report.blockers.map((b) => `- ${b}`).join("\n")}\n解决后再 close_goal。`);
					}
					const r = closeGoal(state);
					if (!r.ok) return fail(r.error);
					let handoffNote = "";
					if (items.length > 0) {
						const handoff = handOffAcceptance(state, items);
						if (!handoff.ok) return fail(handoff.error);
						handoffNote = ` ${items.length} 条验收项交给了验收目标 #${state.acceptance!.id} —— 用户逐条用 /loop-pass 或 /loop-fail 判定。`;
					}
					const downgrades = (goal.amendments ?? []).filter((a) => a.downgrade);
					const downgradeNotice = downgrades.length
						? `\n\n⚠️⚠️ 最终汇报必须告诉用户：执行过程中验收标准被放宽了 ${downgrades.length} 次：\n` +
							downgrades.map((a) => `- ${a.what}（理由：${a.why}）`).join("\n")
						: "";
					return done(`🎉 开发目标「${goal.title}」完成。${handoffNote}${downgradeNotice}`);
				}
				case "reset_acceptance": {
					// The model sends a failed step back after fixing it. It can only
					// reopen the verdict; it can never write "pass" — that stays the
					// user's call.
					const r = resetAcceptanceItem(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`↩ 验收步骤 #${params.id} 退回重判 —— 用户再跑 /loop-pass 或 /loop-fail。`);
				}
				case "get_status": {
					const parts: string[] = [];
					const goal = state.goal;
					if (!goal) {
						parts.push("现在没有开发目标。create_goal 开始。");
					} else {
						const todos = state.todos
							.filter((t) => t.goalId === goal.id)
							.map(
								(t) =>
									`${t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐"} #${t.id} ${t.text}${t.voidReason ? `（作废：${t.voidReason}）` : ""}`,
							);
						parts.push(
							`🎯 目标 #${goal.id}「${goal.title}」[${goal.status}] 类型=${goal.kind} 阶段=${state.phase}\n` +
								`验收标准：\n${goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`).join("\n")}\n` +
								`步骤：\n${todos.join("\n") || "  （无）"}\n` +
								`（内部计数：改动 ${state.mutationSeq} 次，连续失败 ${state.circuitFailures} 次；写闸拦了 ${state.stats.writeGateRefusals} 次，周期汇报拦了 ${state.stats.reportGateFires} 次）`,
						);
					}
					const acc = state.acceptance;
					const acceptanceTodos = state.todos.filter((t) => t.origin === "acceptance");
					if (acc) {
						const accTodos = acceptanceTodos
							.filter((t) => t.goalId === acc.id)
							.map(
								(t) =>
									`${t.status === "completed" ? "✅" : t.status === "voided" ? "❌" : t.status === "cancelled" ? "⊘" : "☐"} #${t.id} ${t.text}${t.voidReason ? `（打回：${t.voidReason}）` : ""}`,
							);
						parts.push(`🧪 验收目标 #${acc.id} [${acc.status}]\n${accTodos.join("\n") || "  （没有条目）"}`);
					}
					const legacyFailed = acceptanceTodos.filter((t) => t.status === "voided" && (!acc || t.goalId !== acc.id));
					if (legacyFailed.length > 0) {
						parts.push(
							`🧪 历史打回项 ${legacyFailed.length} 条\n${legacyFailed.map((t) => `❌ #${t.id} ${t.text}（打回：${t.voidReason}）`).join("\n")}`,
						);
					}
					return done(parts.join("\n\n"));
				}
			}
		},
	});
}
