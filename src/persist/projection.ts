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
		case "cancelled":
			return "[-]";
		default:
			return t.rework ? "[+]" : "[ ]";
	}
}

/**
 * The acceptance inbox as a work log: every item, its verdict, and the
 * reason a failed one was sent back. Closed goals keep this record.
 */
export function renderAcceptanceBlock(state: LoopState, goal: Goal): string {
	const lines: string[] = [];
	lines.push(`## 验收:${goal.title}`);
	lines.push("");
	const items = state.todos.filter((t) => t.goalId === goal.id && t.origin === "acceptance");
	const passed = items.filter((t) => t.status === "completed").length;
	const failed = items.filter((t) => t.status === "voided").length;
	const cancelled = items.filter((t) => t.status === "cancelled").length;
	for (const t of items) {
		const mark = t.status === "completed" ? "[x]" : t.status === "voided" ? "[~]" : t.status === "cancelled" ? "[-]" : "[ ]";
		const reason = t.voidReason ? ` —— 打回:${t.voidReason}` : "";
		lines.push(`- ${mark} #${t.id} ${t.text}${reason}`);
	}
	lines.push("");
	const verdict = goal.status === "completed" ? "已关闭" : goal.status === "abandoned" ? "已放弃" : "开着";
	lines.push(`> ${goal.closedAt?.slice(11, 16) ?? ""} ${verdict} —— 通过 ${passed},打回 ${failed},取消 ${cancelled}`);
	return lines.join("\n");
}

// Exported for tests — the renderer is a pure function of (state, goal).
export function renderGoalBlock(state: LoopState, goal: Goal): string {
	const lines: string[] = [];

	// The surface is a work log: title, one human paragraph, the todo lines.
	// Everything the machine needs (criteria, amendments, verify command)
	// lives in the folded details block — present, complete, but not in the face.
	lines.push(`## ${goal.title}`);
	lines.push("");
	if (goal.requirement) {
		lines.push(goal.requirement);
		lines.push("");
	}
	for (const t of state.todos.filter((t) => t.goalId === goal.id)) {
		const time = t.completedAt ? ` (${t.completedAt.slice(11, 16)})` : "";
		const rework = t.rework && t.status !== "pending" ? "(返工)" : "";
		const voided = t.status === "voided" ? ` —— 作废:${t.voidReason}` : "";
		const deps = t.blockedBy?.length && t.status === "pending" ? ` (等 #${t.blockedBy.join("、#")})` : "";
		lines.push(`- ${statusMark(t)} ${t.text}${time}${rework}${voided}${deps}`);
	}

	// Terminal line on the surface: one line, human-readable.
	if (goal.status === "completed") {
		lines.push("");
		lines.push(`> ${goal.closedAt?.slice(11, 16) ?? ""} 完成,验收全部通过`);
	} else if (goal.status === "abandoned") {
		lines.push("");
		lines.push(`> ${goal.closedAt?.slice(11, 16) ?? ""} 放弃 —— ${goal.abandonReason}`);
	}

	// The machine's ledger, folded away: complete evidence, invisible at a glance.
	lines.push("");
	lines.push("<details>");
	lines.push("<summary>验收与过程</summary>");
	lines.push("");
	if (goal.criteria.length) {
		for (const c of goal.criteria) {
			lines.push(`- 验收 ${c.n} [${c.kind}]:${c.text}`);
		}
		lines.push("");
	}
	if (goal.verifyCommand?.length) {
		lines.push(`- 验证命令:\`${goal.verifyCommand.join(" ")}\``);
	}
	if (goal.branchMode && goal.branchName) {
		lines.push(`- 分支:\`${goal.branchName}\`(基分支 ${goal.baseBranch ?? "?"})`);
	}
	for (const a of goal.amendments) {
		lines.push(`- 修订 ${a.ts.slice(11, 16)}:${a.what} —— ${a.why}`);
	}
	lines.push(`- 状态:${goal.status}(${goal.createdAt.slice(11, 16)} 立项)`);
	lines.push("");
	lines.push("</details>");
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
		writeBlock(file, beginMarker, endMarker, block, goalFileName(goal));

		// The acceptance inbox rides in the same day-file: it is the user's
		// record of what they tried, what failed and why. A closed inbox that
		// leaves no trace is a conversation, not a ledger.
		const acc = state.acceptance;
		if (acc) {
			const accBegin = `<!-- loop-acceptance:${acc.id}:begin -->`;
			const accEnd = `<!-- loop-acceptance:${acc.id}:end -->`;
			const accBlock = `${accBegin}\n${renderAcceptanceBlock(state, acc)}\n${accEnd}`;
			writeBlock(file, accBegin, accEnd, accBlock, goalFileName(goal));
		}
		ensureGitExclude(cwd);
	} catch {
		/* projection failure must never break the loop */
	}
}

/** Replace one marked block inside a day-file, or append it when absent. */
function writeBlock(file: string, beginMarker: string, endMarker: string, block: string, fileName: string): void {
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
		const header = existing.trim().length === 0 ? `# loop-coding 记录 ${fileName.replace(".md", "")}\n\n` : "";
		next = `${header}${existing}${existing.endsWith("\n") || existing.length === 0 ? "" : "\n"}\n${block}\n`;
	}
	writeFileSync(file, next, "utf-8");
}
