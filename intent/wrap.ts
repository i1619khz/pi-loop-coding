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

export const INTENT_FIELD = "i";

export type IntentLanguage = "zh" | "en";

/** Guidance text injected into the `i` parameter description. */
export function intentGuidance(lang: IntentLanguage): string {
	return lang === "zh"
		? "意图声明(必填):用中文简述你这次调用要做什么、为什么,格式「动词短语:细节」,如「读取认证模块:确认 token 刷新逻辑」。不写就无法调用——这是给用户看的过程透明度,也是给账本看的意图记录。"
		: "Intent declaration (required): brief label of what this call does and why, format «Label: detail», e.g. «Reading auth module: confirm token refresh logic». No call without it — process transparency for the user, intent record for the ledger.";
}

/** System-prompt guideline bullet, keyed per tool by pi itself. */
export function intentPromptGuideline(lang: IntentLanguage): string {
	return lang === "zh"
		? "每次工具调用必须填写 i 参数:中文、简短、「动作:细节」格式,说明这一步在做什么、服务于 goal 的哪部分。"
		: "Every tool call must include the i parameter: concise «Label: detail» in the user's language, stating what this step does and which part of the goal it serves.";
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
): void {
	for (const factory of [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition] as const) {
		const original = factory(cwd);
		const wrapped = wrapWithIntent(factory, cwd, lang);
		if (onIntent) {
			const innerExecute = wrapped.execute;
			wrapped.execute = async (toolCallId: string, params: AnyParams, signal: AbortSignal, onUpdate: unknown, ctx: unknown) => {
				const intent = params[INTENT_FIELD];
				if (typeof intent === "string" && intent.trim().length >= 2) {
					try {
						onIntent(original.name, intent.trim());
					} catch {
						/* ledger must never break execution */
					}
				}
				return innerExecute(toolCallId, params, signal, onUpdate, ctx);
			};
		}
		pi.registerTool(wrapped);
	}
}
