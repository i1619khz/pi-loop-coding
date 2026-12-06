/**
 * pi-loop-coding — isolated review subprocess (design doc: issue 5, MVP).
 *
 * Spawns a fresh pi process with read-only tools — no bash, no edit/write —
 * so the reviewer physically cannot contaminate the working tree, and its
 * context is unpolluted by the implementation session's self-rationalization.
 * The reviewer's job: judge each [review] acceptance criterion against the
 * actual code and return a machine-parseable verdict.
 *
 * Parse protocol is strict: if we can't parse a verdict, the review counts
 * as unreliable — an unparsed "looks good" must never become evidence.
 */

import type { Goal } from "../state/types.ts";

export interface ReviewerOutput {
	passed: boolean;
	perCriterion: { n: number; verdict: "pass" | "fail"; note: string }[];
	rawTail: string;
	unreliable: boolean;
}

export function buildReviewPrompt(goal: Goal, cwd: string, diffContext?: { baseBranch: string; branchName: string; diffText: string }): string {
	const reviewCriteria = goal.criteria.filter((c) => c.kind === "review");
	const diffBlock = diffContext
		? [
				``,
				`这次审查按 PR 审:工作在分支 ${diffContext.branchName} 上,基分支是 ${diffContext.baseBranch}。下面是这次工作相对于基分支的全部改动——审查以这个 diff 为准,验收标准没覆盖到的东西不用管:`,
				``,
				"```diff",
				diffContext.diffText,
				"```",
			]
		: [];
	return [
		`你是一个隔离的代码审查员。你没有参与任何实现工作,也不认识写代码的人。你的唯一任务:审查项目 ${cwd} 当前的代码,逐条判定以下验收标准是否成立。`,
		``,
		`项目目标:${goal.title}`,
		`需求:${goal.requirement}`,
		...diffBlock,
		``,
		`待判定的标准:`,
		...reviewCriteria.map((c) => `${c.n}. ${c.text}`),
		``,
		`另外必须检查:测试是否真的覆盖了验收标准(防止"测试通过但什么都没测"的空转)。`,
		``,
		`输出格式严格要求——先读代码,最后输出以下标记块,除此以外别的都不许输出:`,
		``,
		`VERDICT-START`,
		...reviewCriteria.map((c) => `${c.n}: pass或fail | 一句话理由`),
		`VERDICT-END`,
		``,
		`只有标准确实成立才能写 pass。拿不准、没证据、似是而非的一律 fail,并说明缺什么证据。`,
	].join("\n");
}

/**
 * pi --mode json emits JSONL events; assistant text is JSON-embedded, so
 * verdict markers must be extracted from concatenated assistant text,
 * not from the raw stream.
 */
export function extractAssistantText(output: string): string {
	const parts: string[] = [];
	for (const line of output.split("\n")) {
		let d: { type?: string; message?: { role?: string; content?: { type?: string; text?: string }[] } };
		try {
			d = JSON.parse(line);
		} catch {
			continue;
		}
		if (d.type !== "message_end" || d.message?.role !== "assistant") continue;
		for (const c of d.message.content ?? []) {
			if (c.type === "text" && c.text) parts.push(c.text);
		}
	}
	// Fallback for non-JSONL output (print mode): return raw.
	return parts.length ? parts.join("\n") : output;
}

export function parseVerdict(output: string, goal: Goal): ReviewerOutput {
	const reviewCriteria = goal.criteria.filter((c) => c.kind === "review");
	const text = extractAssistantText(output);
	const m = text.match(/VERDICT-START([\s\S]*?)VERDICT-END/);
	if (!m) {
		return { passed: false, perCriterion: [], rawTail: text.slice(-2000), unreliable: true };
	}
	const perCriterion: ReviewerOutput["perCriterion"] = [];
	for (const c of reviewCriteria) {
		const line = m[1]
			.split("\n")
			.map((l) => l.trim())
			.find((l) => l.startsWith(`${c.n}:`));
		if (!line) {
			perCriterion.push({ n: c.n, verdict: "fail", note: "审查员未对该条判定" });
			continue;
		}
		const pass = /^\d+:\s*pass\b/i.test(line);
		const note = line.split("|")[1]?.trim() ?? "";
		perCriterion.push({ n: c.n, verdict: pass ? "pass" : "fail", note });
	}
	const passed = perCriterion.length > 0 && perCriterion.every((p) => p.verdict === "pass");
	return { passed, perCriterion, rawTail: text.slice(-2000), unreliable: false };
}

/**
 * Run the review subprocess. Returns null if the subprocess itself failed
 * to produce output at all (distinct from a parsed "fail").
 */
export async function runReviewer(
	pi: { exec(cmd: string, args: string[], opts?: object): Promise<{ code: number; stdout: string; stderr: string }> },
	goal: Goal,
	cwd: string,
	model?: string,
	diffContext?: { baseBranch: string; branchName: string; diffText: string },
): Promise<{ output: string; ok: boolean }> {
	const prompt = buildReviewPrompt(goal, cwd, diffContext);
	const args = [
		"--mode",
		"json",
		"--no-session",
		"--tools",
		"read,grep,find,ls",
		...(model ? ["--model", model] : []),
		"-p",
		prompt,
	];
	// Spawn the reviewer as node + the HOST pi's own entry script.
	// Rationale, hard-won in e2e: routing through cmd.exe on Windows
	// mangles multi-line arguments (newlines act as command separators) —
	// the reviewer received only the first prompt line and no criteria.
	// process.argv[1] inside an extension is the host pi's cli script and
	// process.execPath is its node — no shell involved at all.
	// Fallback chain: PI_CLI_PATH env override → argv[1] → bare `pi` (posix).
	const cliPath = process.env.PI_CLI_PATH || process.argv[1];
	let cmd: string;
	let finalArgs: string[];
	if (cliPath) {
		cmd = process.execPath;
		finalArgs = [cliPath, ...args];
	} else {
		cmd = "pi";
		finalArgs = args;
	}
	const result = await pi.exec(cmd, finalArgs, { timeout: 300_000, cwd });
	const output = `${result.stdout}\n${result.stderr}`;
	return { output, ok: result.code === 0 };
}
