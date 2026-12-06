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
	splitBlockersByOwner,
} from "./state/store.ts";
import { type Criterion, EMPTY_STATE, type LoopState } from "./state/types.ts";
import { projectToFile } from "./persist/projection.ts";
import { createBranch, createCommit, gitStatus, goalBranchName, mergeBase, type GitExec } from "./state/git.ts";
import { intentPromptGuideline, intentRendererResolver, registerIntentWrappedTools } from "./intent/wrap.ts";
import { loopToolRendererResolver } from "./render/loop-render.ts";
import { collectAssistantSpeech, composeInputRefusal, composeJargonNudge, composeSpeechPrompt, jargonLedgerDetails, scanJargon, scanJargonFields } from "./speech/lint.ts";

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
		n: Type.Number({ description: "stable ordinal, starts at 1" }),
		kind: Type.Union([Type.Literal("machine"), Type.Literal("review"), Type.Literal("human")], {
			description: "how verified: machine=verify command exit code; review=isolated reviewer; human=only the user can judge",
		}),
		text: Type.String({ description: "acceptance criterion in plain words" }),
		proof: Type.Optional(Type.String({ description: "machine-kind optional: named-test substring the verify output must contain" })),
	});

	pi.registerTool({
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
					Type.Literal("get_status"),
				] as const,
				{ description: "action type" },
			),
			title: Type.Optional(Type.String({ description: "goal title (create_goal)" })),
			requirement: Type.Optional(Type.String({ description: "restated requirement: what the user actually wants, in the user's own words (create_goal)" })),
			criteria: Type.Optional(Type.Array(CriterionSchema, { description: "3-7 acceptance criteria, each with a kind label (activate_goal/amend_criteria)" })),
			verifyCommand: Type.Optional(Type.Array(Type.String(), { description: "verify command as argv array, e.g. [\"npm\",\"test\"] (activate_goal)" })),
			branchMode: Type.Optional(Type.Boolean({ description: "branch mode: one goal one branch, review is PR-scoped. On for heavy work, off for light (activate_goal)" })),
			what: Type.Optional(Type.String({ description: "what the amendment changes (amend_criteria)" })),
			why: Type.Optional(Type.String({ description: "the reason — required when abandoning or amending, silent changes are illegal" })),
			todos: Type.Optional(
				Type.Array(
					Type.Union([
						Type.String(),
						Type.Object({
							text: Type.String({ description: "step text" }),
							activeForm: Type.Optional(Type.String({ description: "in-progress display text, e.g. 'writing the tests'" })),
							description: Type.Optional(Type.String({ description: "detailed explanation" })),
							blockedBy: Type.Optional(Type.Array(Type.Number(), { description: "prerequisite step ids — this step can't start before they complete. Cannot reference same-batch steps" })),
						}),
					]),
					{ description: "step list (add_todos): plain strings for simple steps, objects when you need dependencies or display text" },
				),
			),
			rework: Type.Optional(Type.Boolean({ description: "whether these are rework additions (add_todos)" })),
			id: Type.Optional(Type.Number({ description: "todo id (start/complete/void)" })),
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
					if (!params.title || !params.requirement) return fail("create_goal needs title and requirement (the restated requirement).");
					const goalLint = scanJargonFields([
						["title", params.title],
						["requirement", params.requirement],
					]);
					if (goalLint.length > 0) return fail(composeInputRefusal(goalLint));
					const r = createGoal(state, params.title, params.requirement);
					if ("error" in r) return fail(r.error);
					return done(`📋 goal draft #${r.goal.id} created: "${r.goal.title}"\nNext: recon/ask if needed, then activate_goal to freeze acceptance criteria.`);
				}
				case "activate_goal": {
					// Branch mode: create the goal's branch BEFORE freezing — the
					// branch is part of the contract. Plugin creates branches but
					// never commits/pushes/merges; those belong to the user.
					let branchOpts: { branchMode?: boolean; branchName?: string; baseBranch?: string } | undefined;
					if (params.branchMode) {
						const st = await gitStatus(gitExec, ctx.cwd);
						if (!st.isRepo) return fail("branch mode needs the project inside a git repo — this directory isn't one.");
						if (st.dirty) return fail("the working tree has uncommitted changes — branch mode requires a clean start, commit or stash before activating.");
						const goalId = state.goal?.id ?? state.nextGoalId;
						const branchName = goalBranchName(goalId, state.goal?.title ?? "goal");
						const createErr = await createBranch(gitExec, ctx.cwd, branchName);
						if (createErr) return fail(createErr);
						branchOpts = { branchMode: true, branchName, baseBranch: st.branch ?? "main" };
					}
					const critLint = scanJargonFields((params.criteria ?? []).map((c) => [`criterion ${c.n}`, c.text] as [string, string]));
					if (critLint.length > 0) return fail(composeInputRefusal(critLint));
					const r = activateGoal(state, (params.criteria ?? []) as Criterion[], params.verifyCommand, branchOpts);
					if (!r.ok) return fail(r.error);
					const branchLine = branchOpts ? `\nBranch mode: on ${branchOpts.branchName} (base ${branchOpts.baseBranch}). Commit at each step completion; merging back is the user's job.` : "";
					return done(`🎯 goal activated, acceptance criteria frozen (${state.goal?.criteria.length}).${branchLine}\nNext: add_todos to break it into steps.`);
				}
				case "amend_criteria": {
					if (!params.what || !params.why) return fail("amending criteria requires both: what changed and why. Quietly loosening standards mid-work is the exact fraud this prevents.");
					const r = amendCriteria(state, params.what, params.why, (params.criteria ?? []) as Criterion[]);
					if (!r.ok) return fail(r.error);
					return done(`✏️ criteria amended and logged: ${params.what}`);
				}
				case "set_verify_command": {
					if (!params.verifyCommand?.length) return fail("set_verify_command needs a verifyCommand array, e.g. [\"node\",\"test.js\"].");
					if (!params.why) return fail("changing the verify command needs a reason (why).");
					const r = updateVerifyCommand(state, params.verifyCommand, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🔧 verify command changed and logged: ${params.verifyCommand.join(" ")}`);
				}
				case "abandon_goal": {
					if (!params.why) return fail("abandoning a goal requires a reason (why) — abandonment is a legal decision, but it must be explicit.");
					const r = abandonGoal(state, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🗑️ goal abandoned: ${params.why}\nThe record stays in .loop-coding/todo/.`);
				}
				case "add_todos": {
					if (!params.todos?.length) return fail("add_todos needs a todos array.");
					const todoLint = scanJargonFields(
						params.todos.map((entry, i) => [`todo ${i + 1}`, typeof entry === "string" ? entry : entry.text] as [string, string]),
					);
					if (todoLint.length > 0) return fail(composeInputRefusal(todoLint));
					const items = params.todos.map((entry) =>
						typeof entry === "string" ? { text: entry, rework: params.rework } : { ...entry, rework: params.rework },
					);
					const r = addTodos(state, items);
					if (!r.ok) return fail(r.error);
					return done(`📝 added ${params.todos.length} step(s)${params.rework ? " (rework)" : ""}. start_todo the first one.`);
				}
				case "start_todo": {
					const r = startTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`▶ step #${params.id} in progress.`);
				}
				case "complete_todo": {
					const r = completeTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					// Branch mode: a step is a commit unit. We remind — never commit
					// for the user; the message is theirs to write.
					const st = await gitStatus(gitExec, ctx.cwd);
					const decision = branchModeCommitHint(state, st.dirty);
					const hint = decision ? `\n💡 ${decision}` : "";
					return done(`✅ step #${params.id} completed.${hint}`);
				}
				case "void_todo": {
					if (!params.why) return fail("voiding a step requires a reason (why).");
					const r = voidTodo(state, params.id ?? -1, params.why);
					if (!r.ok) return fail(r.error);
					return done(`〜 step #${params.id} voided: ${params.why}`);
				}
				case "verify": {
					const goal = state.goal;
					if (!goal?.verifyCommand?.length) return fail("the goal has no verify command — activate_goal should have been given verifyCommand.");
					// Branch mode discipline: verification must pin a committed,
					// reproducible state — uncommitted changes make "what was
					// verified" unknowable. The user commits; we never do it for them.
					let gitHead: string | undefined;
					if (goal.branchMode) {
						const st = await gitStatus(gitExec, ctx.cwd);
						if (!st.isRepo) return fail("branch-mode goal but the current directory isn't in a git repo.");
						if (st.branch !== goal.branchName) {
							return fail(`not on the goal branch (on ${st.branch ?? "detached HEAD"}, should be ${goal.branchName}) — switch back before verifying; don't accept the wrong code.`);
						}
						if (st.dirty) {
							return fail("the working tree has uncommitted changes — in branch mode, verify must target a committed, reproducible state. Commit first (you write the message), then run verify.");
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
					}, output);
					if (result.code === 0) {
						const hashNote = gitHead ? `, tree at ${gitHead.slice(0, 8)}` : "";
						return done(
							`✅ verify passed (exit 0, evidence #${ev.id}${hashNote}).\n` +
								`⚠️ Any file edit from now on voids this verification — re-run before delivering.\nOutput tail:\n${tail.slice(-800)}`,
						);
					}
					const circuit = state.circuitFailures >= 2 ? `\n🚨 the same failure has hit ${state.circuitFailures} times in a row — stop retrying the same thing, try a different approach or ask the user.` : "";
					return done(`❌ verify failed (exit ${result.code}, evidence #${ev.id}). Failure output tail:\n${tail.slice(-1200)}${circuit}`);
				}
				case "review": {
					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("no active goal to review.");
					if (!goal.criteria.some((c) => c.kind === "review")) return fail("this goal has no [review] criteria — no isolated review needed.");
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
						const diffText = (stat.stdout + "\n" + diff.stdout).slice(0, 8000) || "(empty diff — no commits on the branch yet, nothing to review)";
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
						return done(`⚠️ review ran but its output can't be parsed — doesn't count (the reviewer didn't answer in format).\nRaw output tail:\n${verdict.rawTail.slice(-600)}`);
					}
					if (verdict.passed) {
						return done(`✅ review passed. Note: any file edit after this expires the review.`);
					}
					const notes = verdict.perCriterion.filter((p) => p.verdict === "fail").map((p) => `  ${p.n}. ${p.note}`).join("\n");
					return done(`❌ review failed, issues:\n${notes}\nAfter fixing, verify again and review again.\nReviewer output tail (for diagnosis):\n${verdict.rawTail.slice(-500)}`);
				}
				case "reconcile": {
					const report = reconcileGoal(state, { humanConfirmed: [] });
					const lines = report.criteriaResults.map((r) => {
						const icon = r.verdict === "pass" ? "✅" : r.verdict === "fail" ? "❌" : "❓";
						return `${icon} ${r.n}. [${r.kind}] ${r.text} —— ${r.detail}`;
					});
					const downgrades = (state.goal?.amendments ?? []).filter((a) => a.downgrade);
					if (downgrades.length) {
						lines.push("\n⚠️⚠️ criteria were downgraded — the final report to the user must say so:");
						for (const a of downgrades) lines.push(`  ⚠️ ${a.what} (reason: ${a.why})`);
					}
					lines.push(report.canClose ? "\n🎉 all criteria pass — close_goal is allowed." : `\n⛔ can't finish yet:\n${report.blockers.map((b) => `- ${b}`).join("\n")}`);
					return done(`📊 acceptance reconciliation:\n${lines.join("\n")}`);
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
							// NOTE: this dialog is user-facing UI, not model-facing text —
							// it stays Chinese per the language boundary (model-facing
							// English, user-facing Chinese).
							const input = await ctx.ui.input(
								`人审·标准 ${c.n}:${c.text} —— 确认满足就输入数字 ${nonce}`,
								`输入 ${nonce} 表示确认;别的或留空视为未确认`,
							);
							const outcome = judgeNonceAnswer(input, nonce);
							if (outcome.confirmed) humanConfirmed.push(c.n);
							if (outcome.wrongAnswer) {
								logNonceFailure(state, c.n, input ?? "");
								hollowNotes.push(`criterion ${c.n}'s nonce challenge was answered wrong (doesn't look human) — doesn't count, logged`);
							}
						}
					}
					const report = reconcileGoal(state, { humanConfirmed });
					if (!report.canClose) {
						const hollowPart = hollowNotes.length ? `\nhollow-confirmation log:\n${hollowNotes.map((h) => `- ${h}`).join("\n")}\n` : "\n";
						return fail(`acceptance incomplete, cannot close:\n${report.blockers.map((b) => `- ${b}`).join("\n")}${hollowPart}resolve these, then close_goal.`);
					}
					const r = closeGoal(state);
					if (!r.ok) return fail(r.error);
					const downgrades = (state.goal?.amendments ?? []).filter((a) => a.downgrade);
					const downgradeNotice = downgrades.length
						? `\n\n⚠️⚠️ you MUST declare in the final report to the user: criteria were downgraded ${downgrades.length} time(s) during execution:\n` +
							downgrades.map((a) => `- ${a.what} (reason: ${a.why})`).join("\n")
						: "";
					return done(`🎉 goal "${state.goal?.title}" complete, record archived.${downgradeNotice}`);
				}
				case "get_status": {
					const goal = state.goal;
					if (!goal) return done("no goal right now. create_goal to begin.");
					const todos = state.todos
						.filter((t) => t.goalId === goal.id)
						.map((t) => `${t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐"} #${t.id} ${t.text}${t.voidReason ? ` (voided: ${t.voidReason})` : ""}`);
					return done(
						`🎯 goal #${goal.id} "${goal.title}" [${goal.status}] phase=${state.phase}\n` +
							`acceptance criteria:\n${goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`).join("\n")}\n` +
							`steps:\n${todos.join("\n") || "  (none)"}\n` +
							`(internal counters: mutations=${state.mutationSeq}, consecutive failures=${state.circuitFailures})`,
					);
				}
			}
		},
	});

	pi.registerTool({
		name: "commit",
		label: "Commit",
		description: `Commit code to git. The message goes to git argv directly, no shell — multiline, quotes, hash signs, Chinese, nothing breaks.
- message is required: it IS the commit message, don't build it with scripts;
- files is optional: which files to commit; omit it to commit all current changes (git add -A first);
- on success returns the commit hash and change stats.
Discipline: this tool only acts when explicitly called, never auto-commits; the caller writes the message.`,
		parameters: Type.Object({
			message: Type.String({ description: "the commit message, passed as-is to git — may contain multiline/quotes/hash/Chinese" }),
			files: Type.Optional(Type.Array(Type.String(), { description: "file paths to commit; omit to commit all changes" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: `❌ ${error}` }], details: {}, isError: true });
			const r = await createCommit(gitExec, ctx.cwd, params.message ?? "", params.files);
			if (!r.ok) return fail(r.error ?? "commit failed");
			return {
				content: [{ type: "text" as const, text: `✅ committed ${r.hash} —— ${r.statLine}\nbranch: ${r.branch ?? "detached"}` }],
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
			"Edit files only with the edit and write tools. One edit call can change several separate spots — no scripts for batch edits. " +
			"Scripts in bash (python, node, powershell) may only read and compute, never write files — all writing goes through edit/write so the user sees every change.\n" +
			"</editing>";
		// Commit-message style — the user ranked this a top rule: without it
		// the model drifts back to the oily half-spoken half-translated voice.
		// The hook and the tool validation enforce format; this enforces VOICE.
		sections["loop-coding-commit-style"] =
			"<commit-style>\n" +
			"Commit messages: type(scope)?: subject, and the subject is ONE continuous sentence — verb first, object after, like a normal person describing what they did (添加xx设置 / 修复xx崩溃 / 改用xx实现). " +
			"Never chain clauses with dashes, commas-plus-conjunctions, or english-style structure; never mix spoken and bookish registers; detail goes in the body, not the subject. " +
			"If the subject needs punctuation gymnastics to hold together, it is two thoughts — split them or cut one.\n" +
			"</commit-style>";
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
			// Labels are machine-generated structure — English per the boundary;
			// the title/requirement/criteria content stays in whatever language
			// the user wrote it in, untouched.
			`goal: ${goal.title}`,
			`requirement: ${goal.requirement}`,
			`acceptance criteria (frozen — any change needs a written reason):`,
			...goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`),
			`</loop-goal>`,
		].join("\n");
		// Volatile per step: a few lines at most.
		const current = state.todos.find((t) => t.status === "in_progress");
		const pending = state.todos.filter((t) => t.status === "pending");
		sections["loop-coding-progress"] = [
			current ? `in progress: #${current.id} ${current.text}` : "no step in progress",
			pending.length ? `pending: ${pending.map((t) => `#${t.id}`).join(",")}` : "no pending steps",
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
			// The gate's reach ends where my agency ends: blockers that only
			// the user can resolve (human confirmation) don't block settling.
			// Nagging about them pressures me into shortcuts and can't hurry
			// the user — the ledger keeps them visible regardless.
			const { mine, users } = splitBlockersByOwner(report.blockers);
			if (!report.canClose && mine.length > 0) {
				const signature = mine.join("|");
				const decision = decideSettleNudge(settleNudges, signature);
				settleNudges = decision.next;
				if (!decision.fire) return undefined; // said twice already — user owns the clock now
				const blockersText = mine.map((b) => `- ${b}`).join("\n") +
					(users.length ? `\n(also waiting on you, no rush — not blocking):\n${users.map((b) => `- ${b}`).join("\n")}` : "");
				const content =
					decision.count === 1
						? `[loop-coding] Can't finish yet: goal "${goal.title}" isn't fully accepted:\n` +
							blockersText +
							`\nYou have exactly three options:\n` +
							`1. Finish what's missing: run verify, then reconcile, then close_goal;\n` +
							`2. Abandon the goal: abandon_goal with a written reason — quitting is allowed, quietly dropping it is not;\n` +
							`3. Tell the user what you're stuck on and let them decide.`
						: `[loop-coding] Last reminder: goal "${goal.title}" still isn't accepted, same blockers:\n` +
							blockersText +
							`\nI'm done pushing — a third identical nudge is just noise. The goal stays open from here,` +
							` you decide when to resolve it; the ledger survives across sessions, so you can pick it up any time.` +
							` If the blockers change I'll speak up again.`;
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
				t.status === "completed" ? "done" : t.status === "in_progress" ? "doing" : t.status === "voided" ? `voided (reason: ${t.voidReason})` : "pending";
			return `#${t.id} ${t.text} —— ${mark}`;
		});
		const verifyLines = state.evidence
			.filter((e) => e.goalId === goal.id)
			.map((e) => `verify #${e.id}: exit ${e.exitCode}${e.exitCode !== 0 ? `, failure output tail:${e.outputTail.slice(-300)}` : ""}`)
			.join("\n");
		const verbatimBlock = [
			"--- loop-coding ledger (machine-spliced facts preserved verbatim across compaction — not summary material, do not paraphrase) ---",
			`[goal] ${goal.title} (status: ${goal.status})`,
			`[restated requirement] ${goal.requirement}`,
			"[acceptance criteria, verbatim]",
			...goal.criteria.map((c) => `${c.n}. [${c.kind}] ${c.text}`),
			...(goal.amendments.length
				? [`[criteria amendments] ${goal.amendments.map((a) => `${a.what} (reason: ${a.why})`).join(";")}`]
				: []),
			"[step ledger]",
			...ledgerLines,
			verifyLines ? `[verify evidence]\n${verifyLines}` : "[verify evidence] none yet",
			`[internal counters] mutations=${state.mutationSeq}`,
			"--- loop-coding ledger ends ---",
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
				content: `The context was just compacted. Below are ledger facts machine-preserved before compaction, verbatim, not summary-rewritten — treat as authoritative and continue from them:\n\n${block}`,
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
						`[loop-coding reminder] step #${current.id} "${current.text}" is still in progress. ` +
						`If the user's interruption is handled, return to this step; ` +
						`if the user clearly redirected you, settle the goal first (complete, abandon, or amend), then start the new work.`,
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
