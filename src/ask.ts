/**
 * ask.ts — one reusable single-choice prompt. Any tool or command can call
 * it: goal confirmation now, todo-level questions later. It leans on the
 * host's select/input dialogs so it works in both tool and command contexts.
 */

export interface AskOption {
	label: string;
	description?: string;
}

export interface AskSpec {
	title: string;
	message?: string;
	options: AskOption[];
}

export type AskResult = { kind: "option"; label: string } | { kind: "freeform"; text: string } | undefined;

export interface AskUI {
	hasUI?: boolean;
	ui: {
		select(title: string, options: string[], opts?: unknown): Promise<string | undefined>;
		input(title: string, placeholder?: string, opts?: unknown): Promise<string | undefined>;
	};
}

/**
 * Ask one question. Returns the chosen option, the user's own words, or
 * undefined when they cancel. The "自己写…" row is always appended; a blank
 * custom answer counts as a cancel.
 */
export async function askChoice(ctx: AskUI, spec: AskSpec): Promise<AskResult> {
	if (!ctx.hasUI) return undefined;
	const labels = spec.options.map((o) => (o.description ? `${o.label} —— ${o.description}` : o.label));
	const freeformLabel = "自己写…";
	labels.push(freeformLabel);
	const title = spec.message ? `${spec.title}\n\n${spec.message}` : spec.title;
	const choice = await ctx.ui.select(title, labels);
	if (!choice) return undefined;
	const index = labels.indexOf(choice);
	if (index === spec.options.length) {
		const text = await ctx.ui.input("自己写", "输入你的答案");
		return text?.trim() ? { kind: "freeform", text: text.trim() } : undefined;
	}
	return { kind: "option", label: spec.options[index].label };
}
