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
				`This review is PR-scoped: work happened on branch ${diffContext.branchName}, base branch is ${diffContext.baseBranch}. Below is the complete diff against base — judge by this diff alone; anything the criteria don't cover is out of scope:`,
				``,
				"```diff",
				diffContext.diffText,
				"```",
			]
		: [];
	return [
		`You are an isolated code reviewer. You took no part in any implementation work and you don't know whoever wrote the code. Your only job: review the current code of project ${cwd} and judge each acceptance criterion below, one by one.`,
		``,
		`Project goal: ${goal.title}`,
		`Requirement: ${goal.requirement}`,
		...diffBlock,
		``,
		`Criteria to judge:`,
		...reviewCriteria.map((c) => `${c.n}. ${c.text}`),
		``,
		`Also required: check that tests genuinely cover the criteria — an empty test suite that "passes" without testing anything is a fail.`,
		``,
		`Output format is strict — read the code first, then output exactly this marked block and nothing else:`,
		``,
		`VERDICT-START`,
		...reviewCriteria.map((c) => `${c.n}: pass or fail | one-sentence reason`),
		`VERDICT-END`,
		``,
		`Write pass only when a criterion genuinely holds. Anything uncertain, unevidenced, or merely plausible is a fail — say what evidence is missing.`,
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
			perCriterion.push({ n: c.n, verdict: "fail", note: "reviewer gave no verdict on this criterion" });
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
