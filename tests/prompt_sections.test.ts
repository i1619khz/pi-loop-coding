/**
 * Prompt sections: what the model is told about its own state. Explore mode
 * must reach the prompt — a topic in the widget and nothing in the prompt
 * means the model knows a discussion exists but not that it is inside one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerPromptSections } from "../src/prompt-sections.ts";
import { EMPTY_STATE, type LoopState } from "../src/state/types.ts";

type Handler = (event: { systemPromptOptions?: { sections: Record<string, string> } }) => Promise<unknown>;

function boot(exploring?: LoopState["exploring"]): Handler[] {
	const handlers: Handler[] = [];
	const rt = {
		state: { ...EMPTY_STATE, todos: [], evidence: [], exploring },
		jargonMemo: new Set<string>(),
		pi: {
			on: (name: string, handler: Handler) => {
				if (name === "before_agent_start") handlers.push(handler);
			},
		},
	};
	registerPromptSections(rt as never, "zh");
	return handlers;
}

async function collectSections(exploring?: LoopState["exploring"]): Promise<Record<string, string>> {
	const sections: Record<string, string> = {};
	for (const handler of boot(exploring)) {
		await handler({ systemPromptOptions: { sections } });
	}
	return sections;
}

test("explore mode reaches the system prompt with its topic", async () => {
	const sections = await collectSections({ topic: "暗色模式怎么做干净", startedAt: "" });
	const explore = sections["loop-coding-explore"];
	assert.ok(explore, "explore section present");
	assert.ok(explore.includes("暗色模式怎么做干净"), "topic named");
	assert.ok(explore.includes("只讨论"), "says discussion only");
	assert.ok(explore.includes("understood"), "names the conclusions the goal needs");
});

test("leaving explore mode removes the section", async () => {
	const sections: Record<string, string> = { "loop-coding-explore": "stale from last turn" };
	for (const handler of boot(undefined)) {
		await handler({ systemPromptOptions: { sections } });
	}
	assert.equal(sections["loop-coding-explore"], undefined, "stale section deleted");
});
