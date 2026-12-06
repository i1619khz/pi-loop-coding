/**
 * pi-loop-coding — file projection of the ledger (ORIGINAL).
 * Design: docs/design/03. The file is a one-way projection, never read back:
 * runtime authority lives in tool-result details + custom entries.
 *
 * Path: .loop-coding/todo/YYYY-MM-DD.md (creation date of the goal).
 * Also maintains .git/info/exclude entry by default.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Goal, LoopState, Todo } from "../state/types.ts";

function goalFileName(goal: Goal): string {
	const day = (goal.activatedAt ?? goal.createdAt).slice(0, 10); // YYYY-MM-DD
	return `${day}.md`;
}

function statusMark(t: Todo): string {
	switch (t.status) {
		case "completed":
			return "[x]";
		case "in_progress":
			return "[>]";
		case "voided":
			return "[~]";
		default:
			return t.rework ? "[+]" : "[ ]";
	}
}

function renderGoalBlock(state: LoopState, goal: Goal): string {
	const lines: string[] = [];
	const created = goal.createdAt.slice(11, 16);
	const activated = goal.activatedAt ? `,${goal.activatedAt.slice(11, 16)} 激活` : "";
	lines.push(`## goal:${goal.title}(${created} 立项${activated})`);
	lines.push(`**验收标准**:${goal.criteria.map((c) => `${c.n}. [${c.kind}] ${c.text}`).join(" / ") || "(未冻结)"}`);
	if (goal.verifyCommand?.length) lines.push(`**验证命令**:\`${goal.verifyCommand.join(" ")}\``);
	lines.push(`**状态**:${goal.status}`);
	for (const a of goal.amendments) {
		lines.push(`**修订** ${a.ts.slice(11, 16)}:${a.what} —— 理由:${a.why}`);
	}
	lines.push("");
	for (const t of state.todos.filter((t) => t.goalId === goal.id)) {
		const time = t.completedAt ? ` (${t.completedAt.slice(11, 16)} ✓)` : "";
		const rework = t.rework && t.status !== "pending" ? "(返工)" : "";
		const voided = t.status === "voided" ? ` → 作废:${t.voidReason}` : "";
		const deps = t.blockedBy?.length && t.status === "pending" ? ` (等 #${t.blockedBy.join("、#")})` : "";
		lines.push(`- ${statusMark(t)} ${t.id}. ${t.text}${time}${rework}${voided}${deps}`);
	}
	if (goal.status === "completed") {
		lines.push("");
		lines.push(`**终态**:completed ${goal.closedAt?.slice(11, 16) ?? ""}(验收全部通过)`);
	} else if (goal.status === "abandoned") {
		lines.push("");
		lines.push(`**终态**:abandoned ${goal.closedAt?.slice(11, 16) ?? ""} —— 理由:${goal.abandonReason}`);
	}
	return lines.join("\n");
}

function ensureGitExclude(cwd: string): void {
	try {
		const excludePath = join(cwd, ".git", "info", "exclude");
		if (!existsSync(excludePath)) return;
		const content = readFileSync(excludePath, "utf-8");
		if (!content.includes(".loop-coding/")) {
			appendFileSync(excludePath, "\n# pi-loop-coding ledger projection\n.loop-coding/\n");
		}
	} catch {
		/* non-fatal */
	}
}

/**
 * Rewrite the current goal's block inside its day-file. Simple strategy for
 * MVP: each goal owns one block delimited by a marker comment; the block is
 * regenerated wholesale on every projection.
 */
export async function projectToFile(state: LoopState, cwd: string): Promise<void> {
	const goal = state.goal;
	if (!goal) return;
	try {
		const dir = join(cwd, ".loop-coding", "todo");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, goalFileName(goal));
		const beginMarker = `<!-- loop-goal:${goal.id}:begin -->`;
		const endMarker = `<!-- loop-goal:${goal.id}:end -->`;
		const block = `${beginMarker}\n${renderGoalBlock(state, goal)}\n${endMarker}`;

		let existing = "";
		try {
			existing = readFileSync(file, "utf-8");
		} catch {
			/* new file */
		}

		let next: string;
		if (existing.includes(beginMarker) && existing.includes(endMarker)) {
			const before = existing.slice(0, existing.indexOf(beginMarker));
			const after = existing.slice(existing.indexOf(endMarker) + endMarker.length);
			next = `${before}${block}${after}`;
		} else {
			const header = existing.trim().length === 0 ? `# loop-coding 记录 ${goalFileName(goal).replace(".md", "")}\n\n` : "";
			next = `${header}${existing}${existing.endsWith("\n") || existing.length === 0 ? "" : "\n"}\n${block}\n`;
		}
		writeFileSync(file, next, "utf-8");
		ensureGitExclude(cwd);
	} catch {
		/* projection failure must never break the loop */
	}
}
