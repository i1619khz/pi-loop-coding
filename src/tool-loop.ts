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
	handOffAcceptance,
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
				Type.Array(CriterionSchema, {
					description: "3-7 acceptance criteria, each with a kind label (activate_goal/amend_criteria)",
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
			did: Type.Optional(Type.String({ description: "what the step actually did (complete_todo)" })),
			evidence: Type.Optional(
				Type.String({ description: "what proves it — test output, a file read, a command result (complete_todo)" }),
			),
			unverified: Type.Optional(Type.String({ description: "what is still unverified; write 无 when nothing is (complete_todo)" })),
			next: Type.Optional(Type.String({ description: "what comes next (complete_todo)" })),
			drift: Type.Optional(
				Type.String({ description: "against the goal: still on it, or drifting? Say so in your own words (complete_todo)" }),
			),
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

			switch (params.action) {
				case "create_goal": {
					if (!params.title || !params.requirement)
						return fail("create_goal needs title and requirement (the restated requirement).");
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
							return fail("an acceptance goal starts with its trial list — pass todos, each as «动作 → 预期».");
						}
						const itemCheck = validateAcceptanceItems(
							params.todos.map((entry) => (typeof entry === "string" ? entry : entry.text)),
						);
						if (!itemCheck.ok) return fail(itemCheck.error);
					}
					const r = createGoal(state, params.title, params.requirement, kind);
					if ("error" in r) return fail(r.error);
					if (kind === "acceptance") {
						const items = (params.todos ?? []).map((entry) => (typeof entry === "string" ? entry : entry.text));
						const add = addAcceptanceItems(state, items);
						if (!add.ok) return fail(add.error);
						return done(
							`🧪 acceptance goal #${r.goal.id} created with ${items.length} item(s). The user closes each with /loop pass or /loop fail.`,
						);
					}
					return done(
						`📋 goal draft #${r.goal.id} created: "${r.goal.title}"\nNext: recon/ask if needed, then activate_goal to freeze acceptance criteria.`,
					);
				}
				case "activate_goal": {
					// Check everything BEFORE any side effect. A refused activation
					// used to leave a branch behind and a goal already frozen into
					// active — no longer activatable, no steps attached.
					const criteria = (params.criteria ?? []) as Criterion[];
					const precheck = validateActivation(state, criteria, params.verifyCommand);
					if (!precheck.ok) return fail(precheck.error);
					const critLint = scanJargonFields(criteria.map((c) => [`criterion ${c.n}`, c.text] as [string, string]));
					if (critLint.length > 0) return fail(composeInputRefusal(critLint));
					if (!params.todos?.length) {
						return fail(
							"activation needs the first batch of steps — pass todos with activate_goal (more can be added later with add_todos). A goal without a plan isn't a plan.",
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
							branchSkippedReason = "not a git repo — branch mode skipped";
						} else if (st.dirty) {
							return fail(
								"the working tree has uncommitted changes — branch mode requires a clean start, commit or stash before activating.",
							);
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
						? `\nBranch mode: on ${branchOpts.branchName} (base ${branchOpts.baseBranch}). Commit at each step completion; merging back is the user's job.`
						: branchSkippedReason
							? `\nBranch mode: ${branchSkippedReason}.`
							: "\nBranch mode: off (explicit opt-out) — working straight on the current branch.";
					return done(
						`🎯 goal activated, acceptance criteria frozen (${state.goal?.criteria.length}), ${params.todos.length} step(s) planned.${branchLine}\nNext: start_todo the first step.`,
					);
				}
				case "amend_criteria": {
					if (!params.what || !params.why)
						return fail(
							"amending criteria requires both: what changed and why. Quietly loosening standards mid-work is the exact fraud this prevents.",
						);
					const r = amendCriteria(state, params.what, params.why, (params.criteria ?? []) as Criterion[]);
					if (!r.ok) return fail(r.error);
					return done(`✏️ criteria amended and logged: ${params.what}`);
				}
				case "set_verify_command": {
					if (!params.verifyCommand?.length)
						return fail('set_verify_command needs a verifyCommand array, e.g. ["node","test.js"].');
					if (!params.why) return fail("changing the verify command needs a reason (why).");
					const r = updateVerifyCommand(state, params.verifyCommand, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🔧 verify command changed and logged: ${params.verifyCommand.join(" ")}`);
				}
				case "abandon_goal": {
					if (!params.why)
						return fail(
							"abandoning a goal requires a reason (why) — abandonment is a legal decision, but it must be explicit.",
						);
					const r = abandonGoal(state, params.why);
					if (!r.ok) return fail(r.error);
					return done(`🗑️ goal abandoned: ${params.why}\nThe record stays in .loop-coding/todo/.`);
				}
				case "add_todos": {
					if (!params.todos?.length) return fail("add_todos needs a todos array.");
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
					return done(`📝 added ${params.todos.length} step(s)${params.rework ? " (rework)" : ""}. start_todo the first one.`);
				}
				case "start_todo": {
					const r = startTodo(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`▶ step #${params.id} in progress.`);
				}
				case "complete_todo": {
					const report =
						params.did || params.evidence || params.unverified || params.next || params.drift
							? {
									did: params.did ?? "",
									evidence: params.evidence ?? "",
									unverified: params.unverified ?? "",
									next: params.next ?? "",
									drift: params.drift ?? "",
								}
							: undefined;
					const r = completeTodo(state, params.id ?? -1, report, "model");
					if (!r.ok) return fail(r.error);
					// Branch mode: a step is a commit unit. We remind — never commit
					// for the user; the message is theirs to write.
					const st = await gitStatus(rt.gitExec, ctx.cwd);
					const decision = branchModeCommitHint(state, st.dirty);
					const hint = decision ? `\n💡 ${decision}` : "";
					// The report belongs in the transcript, not only in the widget:
					// the user reads the conversation, and a step that says nothing is
					// exactly the silence this report exists to break.
					const reportText = report
						? `\ndid: ${report.did}\nevidence: ${report.evidence}\nunverified: ${report.unverified}\nnext: ${report.next}\ndrift: ${report.drift}`
						: "";
					return done(`✅ step #${params.id} completed.${reportText}${hint}`);
				}
				case "void_todo": {
					if (!params.why) return fail("voiding a step requires a reason (why).");
					const r = voidTodo(state, params.id ?? -1, params.why, "model");
					if (!r.ok) return fail(r.error);
					return done(`〜 step #${params.id} voided: ${params.why}`);
				}
				case "verify": {
					const goal = state.goal;
					if (!goal?.verifyCommand?.length)
						return fail("the goal has no verify command — activate_goal should have been given verifyCommand.");
					// Branch mode discipline: verification must pin a committed,
					// reproducible state — uncommitted changes make "what was
					// verified" unknowable. The user commits; we never do it for them.
					let gitHead: string | undefined;
					if (goal.branchMode) {
						const st = await gitStatus(rt.gitExec, ctx.cwd);
						if (!st.isRepo) return fail("branch-mode goal but the current directory isn't in a git repo.");
						if (st.branch !== goal.branchName) {
							return fail(
								`not on the goal branch (on ${st.branch ?? "detached HEAD"}, should be ${goal.branchName}) — switch back before verifying; don't accept the wrong code.`,
							);
						}
						if (st.dirty) {
							return fail(
								"the working tree has uncommitted changes — in branch mode, verify must target a committed, reproducible state. Commit first (you write the message), then run verify.",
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
						const hashNote = gitHead ? `, tree at ${gitHead.slice(0, 8)}` : "";
						return done(
							`✅ verify passed (exit 0, evidence #${ev.id}${hashNote}).\n` +
								`⚠️ Any file edit from now on voids this verification — re-run before delivering.\nOutput tail:\n${tail.slice(-800)}`,
						);
					}
					const circuit =
						state.circuitFailures >= 2
							? `\n🚨 the same failure has hit ${state.circuitFailures} times in a row — stop retrying the same thing, try a different approach or ask the user.`
							: "";
					return done(
						`❌ verify failed (exit ${result.code}, evidence #${ev.id}). Failure output tail:\n${tail.slice(-1200)}${circuit}`,
					);
				}
				case "review": {
					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("no active goal to review.");
					if (!goal.criteria.some((c) => c.kind === "review"))
						return fail("this goal has no [review] criteria — no isolated review needed.");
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
						const diffText =
							(stat.stdout + "\n" + diff.stdout).slice(0, 8000) ||
							"(empty diff — no commits on the branch yet, nothing to review)";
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
							`⚠️ review ran but its output can't be parsed — doesn't count (the reviewer didn't answer in format).\nRaw output tail:\n${verdict.rawTail.slice(-600)}`,
						);
					}
					if (verdict.passed) {
						return done(`✅ review passed. Note: any file edit after this expires the review.`);
					}
					const notes = verdict.perCriterion
						.filter((p) => p.verdict === "fail")
						.map((p) => `  ${p.n}. ${p.note}`)
						.join("\n");
					return done(
						`❌ review failed, issues:\n${notes}\nAfter fixing, verify again and review again.\nReviewer output tail (for diagnosis):\n${verdict.rawTail.slice(-500)}`,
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
						lines.push("\n⚠️⚠️ criteria were downgraded — the final report to the user must say so:");
						for (const a of downgrades) lines.push(`  ⚠️ ${a.what} (reason: ${a.why})`);
					}
					lines.push(
						report.canClose
							? "\n🎉 all criteria pass — close_goal is allowed."
							: `\n⛔ can't finish yet:\n${report.blockers.map((b) => `- ${b}`).join("\n")}`,
					);
					return done(`📊 acceptance reconciliation:\n${lines.join("\n")}`);
				}
				case "close_goal": {
					// target picks which goal: the model's own development goal
					// (default) or the user's acceptance inbox. Acceptance needs an
					// explicit target because both can be open at the same time.
					const target = params.target === "acceptance" ? "acceptance" : "development";

					if (target === "acceptance") {
						const goal = state.acceptance;
						if (!goal || goal.status !== "active") return fail("no active acceptance goal to close.");
						const open = state.todos.filter(
							(t) => t.goalId === goal.id && (t.status === "pending" || t.status === "in_progress"),
						);
						if (open.length > 0) {
							return fail(
								`acceptance has ${open.length} step(s) without a verdict — the user runs /loop pass <id> or /loop fail <id> <reason> for each.`,
							);
						}
						const failed = state.todos.filter((t) => t.origin === "acceptance" && t.status === "voided");
						const r = closeAcceptanceGoal(state);
						if (!r.ok) return fail(r.error);
						const note = failed.length
							? `\n${failed.length} step(s) failed — open a development goal to fix them:\n${failed.map((t) => `- #${t.id} ${t.text} —— ${t.voidReason}`).join("\n")}`
							: "\nAll acceptance steps passed.";
						return done(`✅ acceptance goal "${goal.title}" closed.${note}`);
					}

					const goal = state.goal;
					if (!goal || goal.status !== "active") return fail("no active goal to close.");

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
						return fail(
							`acceptance incomplete, cannot close:\n${report.blockers.map((b) => `- ${b}`).join("\n")}\nresolve these, then close_goal.`,
						);
					}
					const r = closeGoal(state);
					if (!r.ok) return fail(r.error);
					let handoffNote = "";
					if (items.length > 0) {
						const handoff = handOffAcceptance(state, items);
						if (!handoff.ok) return fail(handoff.error);
						handoffNote = ` ${items.length} acceptance item(s) handed to acceptance goal #${state.acceptance!.id} — the user closes each with /loop pass or /loop fail.`;
					}
					const downgrades = (goal.amendments ?? []).filter((a) => a.downgrade);
					const downgradeNotice = downgrades.length
						? `\n\n⚠️⚠️ you MUST declare in the final report to the user: criteria were downgraded ${downgrades.length} time(s) during execution:\n` +
							downgrades.map((a) => `- ${a.what} (reason: ${a.why})`).join("\n")
						: "";
					return done(`🎉 development goal "${goal.title}" complete.${handoffNote}${downgradeNotice}`);
				}
				case "reset_acceptance": {
					// The model sends a failed step back after fixing it. It can only
					// reopen the verdict; it can never write "pass" — that stays the
					// user's call.
					const r = resetAcceptanceItem(state, params.id ?? -1);
					if (!r.ok) return fail(r.error);
					return done(`↩ acceptance step #${params.id} sent back for a re-judge — the user runs /loop pass or /loop fail again.`);
				}
				case "get_status": {
					const parts: string[] = [];
					const goal = state.goal;
					if (!goal) {
						parts.push("no development goal right now. create_goal to begin.");
					} else {
						const todos = state.todos
							.filter((t) => t.goalId === goal.id)
							.map(
								(t) =>
									`${t.status === "completed" ? "✅" : t.status === "in_progress" ? "▶" : t.status === "voided" ? "〜" : "☐"} #${t.id} ${t.text}${t.voidReason ? ` (voided: ${t.voidReason})` : ""}`,
							);
						parts.push(
							`🎯 goal #${goal.id} "${goal.title}" [${goal.status}] kind=${goal.kind} phase=${state.phase}\n` +
								`acceptance criteria:\n${goal.criteria.map((c) => `  ${c.n}. [${c.kind}] ${c.text}`).join("\n")}\n` +
								`steps:\n${todos.join("\n") || "  (none)"}\n` +
								`(internal counters: mutations=${state.mutationSeq}, consecutive failures=${state.circuitFailures})`,
						);
					}
					const acc = state.acceptance;
					const acceptanceTodos = state.todos.filter((t) => t.origin === "acceptance");
					if (acc) {
						const accTodos = acceptanceTodos
							.filter((t) => t.goalId === acc.id)
							.map(
								(t) =>
									`${t.status === "completed" ? "✅" : t.status === "voided" ? "❌" : "☐"} #${t.id} ${t.text}${t.voidReason ? ` (failed: ${t.voidReason})` : ""}`,
							);
						parts.push(`🧪 acceptance goal #${acc.id} [${acc.status}]\n${accTodos.join("\n") || "  (no items)"}`);
					}
					const legacyFailed = acceptanceTodos.filter((t) => t.status === "voided" && (!acc || t.goalId !== acc.id));
					if (legacyFailed.length > 0) {
						parts.push(
							`🧪 legacy failed items ${legacyFailed.length}\n${legacyFailed.map((t) => `❌ #${t.id} ${t.text} (failed: ${t.voidReason})`).join("\n")}`,
						);
					}
					return done(parts.join("\n\n"));
				}
			}
		},
	});
}
