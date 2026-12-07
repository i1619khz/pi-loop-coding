/**
 * pi-loop-coding — intent declaration wrappers (design doc 02).
 *
 * Structure adapted from pi's built-in-tool-renderer.ts example (MIT):
 * same-name registration shadows built-ins; execution delegates to the
 * original definitions created by the factories; renderers omitted so
 * built-in rendering is inherited untouched.
 *
 * ORIGINAL policy layer:
 * - schema extended with a REQUIRED `i` field (minLength 2) — the intent
 *   declaration. Missing/empty fails schema validation: no declaration,
 *   no call. Structural slot, not prompt pleading (oh-my-pi's insight).
 * - guidance localized to the user's language (oh-my-pi does not localize).
 * - `i` is stripped before delegating — pure metadata, never reaches the
 *   real tool.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { Text, VStack } from "@earendil-works/pi-tui";

export const INTENT_FIELD = "i";

export type IntentLanguage = "zh" | "en";

/** Guidance text injected into the `i` parameter description. */
export function intentGuidance(lang: IntentLanguage): string {
	return lang === "zh"
		? "必填:用中文一句话说清这次调用要干什么,格式「做什么:具体细节」,如「读认证模块:确认 token 刷新逻辑」。不填这个参数就无法调用工具——用户能看到你在做什么。"
		: "Intent declaration (required): brief label of what this call does and why, format «Label: detail», e.g. «Reading auth module: confirm token refresh logic». No call without it — process transparency for the user, intent record for the ledger.";
}

/** System-prompt guideline bullet, keyed per tool by pi itself. */
export function intentPromptGuideline(lang: IntentLanguage): string {
	return lang === "zh"
		? "每次调用工具都要填 i 参数:中文、简短、「做什么:细节」格式,让用户一眼看懂你这一步在干嘛。"
		: "Every tool call must include the i parameter: concise «Label: detail» in the user's language, stating what this step does and which part of the goal it serves.";
}

/**
 * Compose the intent line shown above every tool call. Pure and exported
 * for tests: the line is dim so it reads as annotation, not content.
 */
export function composeIntentPrefix(toolName: string, intent: string): string {
	return `💭 ${toolName} · ${intent}`;
}

/**
 * Wrap a renderCall: intent line on top, original rendering below untouched.
 * Falls back to intent-only when the original tool has no renderer of its own
 * (custom pi builds can ship definitions without renderers).
 */
/**
 * pi repaints a tool call repeatedly while arguments stream in and results
 * arrive, handing the renderer its own previous component back as
 * `context.lastComponent`. Built-in renderers exploit that: the bash one
 * mutates the Text it built last time via setText(). If we hand them our
 * VStack wrapper, they crash (no setText on a stack) and pi degrades to the
 * raw key=value dump. So the wrapper must firewall lastComponent: downstream
 * always starts fresh, and we rebuild the intent line above whatever fresh
 * component it produces. Cost: losing in-place text updates — correctness
 * first, the repaint region is one line plus the command line.
 */
export function wrapRenderCall(toolName: string, downstream: ((args: any, theme: any, context: any) => any) | undefined) {
	return function renderCall(args: Record<string, unknown>, theme: any, context: any) {
		const intent = typeof args?.[INTENT_FIELD] === "string" ? (args[INTENT_FIELD] as string) : "";
		const intentText = new Text(theme.fg("dim", composeIntentPrefix(toolName, intent)), 0, 0);
		if (downstream) {
			const freshContext = { ...(context ?? {}), lastComponent: undefined };
			const below = downstream(args, theme, freshContext);
			return new VStack([intentText, below]);
		}
		const path = args.path ?? args.command ?? "";
		return new VStack([intentText, new Text(theme.fg("toolTitle", `${toolName} ${String(path)}`), 0, 0)]);
	};
}

/** Same firewall for result rendering: bash rebuilds a cached Container child-by-child. */
export function wrapRenderResult(downstream: ((result: any, options: any, theme: any, context: any) => any) | undefined) {
	if (!downstream) return undefined;
	return function renderResult(result: unknown, options: unknown, theme: any, context: any) {
		const freshContext = { ...(context ?? {}), lastComponent: undefined };
		return downstream(result, options, theme, freshContext);
	};
}

/** Tools whose calls carry the intent field. */
export const INTENT_TOOLS = ["read", "bash", "edit", "write"] as const;

/**
 * Renderer-chain resolver: for intent-carrying tools, stack the intent line
 * above whatever the rest of the chain renders (usually the built-in
 * renderer). Everything else passes through untouched.
 */
export function intentRendererResolver(toolName: string, next: () => { renderCall?: any; renderResult?: any } | undefined) {
	if (!(INTENT_TOOLS as readonly string[]).includes(toolName)) return next();
	const base = next();
	return {
		renderCall: wrapRenderCall(toolName, base?.renderCall),
		renderResult: wrapRenderResult(base?.renderResult),
	};
}

type AnyParams = Record<string, unknown>;

/**
 * Wrap one built-in tool factory: extend its schema with required `i`,
 * strip it at execution, delegate everything else.
 */
function wrapWithIntent(factory: (cwd: string) => any, cwd: string, lang: IntentLanguage) {
	const original = factory(cwd);
	const originalSchema = original.parameters as {
		properties?: Record<string, TSchema>;
		required?: string[];
	};

	// Rebuild as a TypeBox object: original properties + required intent field.
	// `i` goes first in property order for visibility in constrained sampling.
	const parameters = Type.Object(
		{
			[INTENT_FIELD]: Type.String({
				minLength: 2,
				description: intentGuidance(lang),
			}),
			...(originalSchema.properties ?? {}),
		},
		{ additionalProperties: false },
	);

	return {
		...original,
		parameters,
		async execute(toolCallId: string, params: AnyParams, signal: AbortSignal, onUpdate: unknown, ctx: unknown) {
			const { [INTENT_FIELD]: _intent, ...rest } = params;
			return original.execute(toolCallId, rest, signal, onUpdate, ctx);
		},
	};
}

/**
 * Register intent-wrapped read/bash/edit/write. Returns the intent text of
 * the current call for the ledger's drift signal via the onIntent callback —
 * every declaration is consumed twice: process transparency for the user,
 * drift signal for the ledger (doc 02 §bonus).
 */
export function registerIntentWrappedTools(
	pi: ExtensionAPI,
	cwd: string,
	lang: IntentLanguage,
	onIntent?: (toolName: string, intent: string) => void,
	writeGate?: (toolName: string) => string | null,
): void {
	for (const factory of [
		createReadToolDefinition,
		createBashToolDefinition,
		createEditToolDefinition,
		createWriteToolDefinition,
	] as const) {
		const original = factory(cwd);
		const wrapped = wrapWithIntent(factory, cwd, lang);
		if (onIntent || writeGate) {
			const innerExecute = wrapped.execute;
			wrapped.execute = async (toolCallId: string, params: AnyParams, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => {
				const intent = params[INTENT_FIELD];
				if (onIntent && typeof intent === "string" && intent.trim().length >= 2) {
					try {
						onIntent(original.name, intent.trim());
					} catch {
						/* ledger must never break execution */
					}
				}
				// The write gate — edit/write carry real mutations, read/bash do
				// not (bash spawns are the caller's own responsibility). No active
				// goal means no writes, unless the user opened quick mode. This is
				// a quality gate, not a nudge: it blocks, it never pokes.
				if (writeGate && (original.name === "edit" || original.name === "write")) {
					const refusal = writeGate(original.name);
					if (refusal) {
						return { content: [{ type: "text" as const, text: refusal }], details: {}, isError: true };
					}
				}
				return innerExecute(toolCallId, params, signal, onUpdate, ctx);
			};
		}
		pi.registerTool(wrapped);
	}
}
