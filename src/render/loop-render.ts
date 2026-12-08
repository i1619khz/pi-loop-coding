/**
 * pi-loop-coding — human-language rendering for the loop and commit tools.
 *
 * Original work. Rides pi's renderer chain (pi.registerToolRenderer), never
 * touches tool definitions: the tool says what it does in machine terms, the
 * screen says it in human terms.
 */

import { Text } from "@earendil-works/pi-tui";

/** Human label per loop action — the screen is a work log, not a REPL. */
export function loopActionLabel(action: string): string {
	const labels: Record<string, string> = {
		create_goal: "立目标",
		activate_goal: "冻结验收标准,开工",
		amend_criteria: "修订验收标准",
		set_verify_command: "设定验证命令",
		add_todos: "分解步骤",
		start_todo: "开始一个步骤",
		complete_todo: "完成一个步骤",
		void_todo: "作废一个步骤",
		verify: "跑验证",
		review: "独立审查",
		reconcile: "核对验收",
		close_goal: "关闭目标",
		abandon_goal: "放弃目标",
		get_status: "查看进度",
	};
	return labels[action] ?? action;
}

/**
 * One human line for a loop call. Pure, exported for tests.
 * Key arguments ride along: which step, which goal — never the whole dump.
 */
export function describeLoopCall(args: Record<string, unknown>): string {
	const action = typeof args?.action === "string" ? args.action : "";
	const label = loopActionLabel(action);
	switch (action) {
		case "create_goal":
			return `${label}:${truncate(String(args.title ?? ""), 40)}`;
		case "start_todo":
		case "complete_todo":
		case "void_todo":
			return `${label} #${args.id ?? "?"}`;
		case "abandon_goal":
			return `${label} —— ${truncate(String(args.why ?? ""), 40)}`;
		default:
			return label;
	}
}

/**
 * The commit tool takes structured parts, not a message — the display
 * assembles the same head the tool will: type(scope): subject. Fields
 * arrive one at a time while arguments stream, so every part is optional.
 */
export function describeCommitCall(args: Record<string, unknown>): string {
	const type = typeof args?.type === "string" ? args.type : "";
	const scope = typeof args?.scope === "string" ? args.scope : "";
	const subject = typeof args?.subject === "string" ? args.subject : "";
	const head = type && scope ? `${type}(${scope}): ${subject}` : subject;
	return `提交:${truncate(head, 60)}`;
}

export function truncate(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** Field labels the screen shows — the tool speaks English, the user doesn't. */
const REPORT_LABELS: Record<string, string> = {
	did: "做了什么",
	evidence: "证据",
	unverified: "还没验",
	next: "下一步",
	drift: "跑偏自查",
};

/**
 * Reformat a loop tool result for the screen. Only complete_todo is
 * rewritten — other actions keep their text; the point is that a step's
 * report reads as a work log, not as a field dump.
 */
export function formatLoopResult(
	action: string,
	text: string,
	theme: { fg: (c: string, s: string) => string },
): string | undefined {
	if (action !== "complete_todo") return undefined;
	const out: string[] = [];
	for (const line of text.split("\n")) {
		const step = line.match(/^✅ step #(\d+) completed\.$/);
		if (step) {
			out.push(`✅ 完成步骤 #${step[1]}`);
			continue;
		}
		const field = line.match(/^(did|evidence|unverified|next|drift): (.*)$/);
		if (field) {
			const label = REPORT_LABELS[field[1]] ?? field[1];
			out.push(`  ${theme.fg("muted", label)}  ${field[2]}`);
			continue;
		}
		if (line.startsWith("💡 branch mode:")) {
			out.push("💡 改动还没提交，提交后再验证");
			continue;
		}
		if (line.trim()) out.push(line);
	}
	return out.join("\n");
}

function renderLine(text: string, theme: { fg: (c: string, s: string) => string; bold: (s: string) => string }) {
	return new Text(theme.fg("toolTitle", theme.bold(text)), 0, 0);
}

/**
 * Renderer-chain entries for loop and commit. Composes with the existing
 * intent resolver — this resolver only claims the two tools it knows,
 * everything else passes down the chain untouched.
 */
export function loopToolRendererResolver(toolName: string, next: () => { renderCall?: any; renderResult?: any } | undefined) {
	if (toolName === "loop") {
		return {
			renderCall: (args: Record<string, unknown>, theme: any) => renderLine(`⚙️ ${describeLoopCall(args)}`, theme),
			renderResult: (result: any, _options: any, theme: any, context: any) => {
				const action = String(context?.args?.action ?? "");
				const raw = result?.content?.[0]?.text;
				const text = typeof raw === "string" ? raw : "";
				const formatted = formatLoopResult(action, text, theme);
				return new Text(formatted ?? text, 0, 0);
			},
		};
	}
	if (toolName === "commit") {
		return {
			renderCall: (args: Record<string, unknown>, theme: any) => renderLine(`📝 ${describeCommitCall(args)}`, theme),
		};
	}
	return next();
}
