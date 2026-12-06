/**
 * prompt-sections.ts — everything injected into the system prompt, in one
 * place: intent guideline, plain-speech rule, editing discipline, commit
 * style, plus the goal anchor (static contract + volatile progress).
 *
 * Cache discipline (pi diffs sections and patches only what changed):
 * - static content lives in its own section — cache-hit for long stretches;
 * - volatile content lives in a separate tiny section — changes per step
 *   transition, never per turn;
 * - high-frequency values (mutationSeq, counters, timestamps) are BANNED
 *   from sections; they belong in tool results, which are re-sent anyway.
 */

import type { Runtime } from "./runtime.ts";
import { intentPromptGuideline } from "./intent/wrap.ts";
import { composeSpeechPrompt } from "./speech/lint.ts";

export function registerPromptSections(rt: Runtime, intentLang: "zh" | "en") {
	rt.pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions?.sections as Record<string, string> | undefined;
		if (!sections) return undefined;
		sections["loop-coding-intent"] = intentPromptGuideline(intentLang);
		// Plain-speech rule, user-redesigned: the static part stays tiny — a
		// principle, not the word list. The list itself is data (speech/lint.ts)
		// the scanner already uses; words get named here only after actual use,
		// collected by the message_end memo. No offense, zero cost.
		sections["loop-coding-speech"] = composeSpeechPrompt([...rt.jargonMemo]);
		// Editing discipline — prevention layer only (user decision: no hard
		// interception). Edit tool batches multiple disjoint changes in one call;
		// scripts through bash are read-only by rule.
		sections["loop-coding-editing"] =
			"<editing>\n" +
			"Edit files only with the edit and write tools. One edit call can change several separate spots — no scripts for batch edits. " +
			"Scripts in bash (python, node, powershell) may only read and compute, never write files — all writing goes through edit/write so the user sees every change.\n" +
			"</editing>";
		// Ask-before-acting — the lesson of the /loop close double rework: under
		// pressure, understanding is the first thing cut because it produces no
		// visible progress. But a requirement built on a guessed meaning is rework
		// with interest. When the user's words carry two readings, lay both out
		// and let them pick — never pick one silently and run.
		sections["loop-coding-ask-first"] =
			"<ask-first>\n" +
			"When a requirement is ambiguous, ask before acting — lay out the readings you see and let the user pick. Never pick one silently and run. " +
			"Asking produces no visible progress, but guessing wrong is rework with interest: this project's /loop close was rebuilt twice because a skipped question.\n" +
			"</ask-first>";
		// Commit-message style — the user ranked this a top rule: without it
		// the model drifts back to the oily half-spoken half-translated voice.
		// The hook and the tool validation enforce format; this enforces VOICE.
		sections["loop-coding-commit-style"] =
			"<commit-style>\n" +
			"Commit messages: type(scope): subject — scope is MANDATORY (feat(loop)/fix(gates)/refactor(state)), user ruling, no exceptions. The subject is ONE continuous sentence — verb first, object after, like a normal person describing what they did (添加xx设置 / 修复xx崩溃 / 改用xx实现). " +
			"No spaces around Chinese-English boundaries in the subject (关闭goal前 not 关闭 goal 前). " +
			"Never chain clauses with dashes, commas-plus-conjunctions, or english-style structure; never mix spoken and bookish registers; detail goes in the body, not the subject. " +
			"If the subject needs punctuation gymnastics to hold together, it is two thoughts — split them or cut one.\n" +
			"</commit-style>";
		return undefined;
	});

	// Drift anchor — goal contract (static per goal) + progress (volatile
	// per step). Single-voice axiom: the loop state machine is the only
	// process authority, and this is its voice in the prompt.
	rt.pi.on("before_agent_start", async (event) => {
		const sections = event.systemPromptOptions?.sections as Record<string, string> | undefined;
		if (!sections) return undefined;
		const goal = rt.state?.goal;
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
		const current = rt.state.todos.find((t) => t.status === "in_progress");
		const pending = rt.state.todos.filter((t) => t.status === "pending");
		sections["loop-coding-progress"] = [
			current ? `in progress: #${current.id} ${current.text}` : "no step in progress",
			pending.length ? `pending: ${pending.map((t) => `#${t.id}`).join(",")}` : "no pending steps",
		].join("\n");
		return undefined;
	});
}
