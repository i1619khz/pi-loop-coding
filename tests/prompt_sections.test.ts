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

async function collectMessages(exploring?: LoopState["exploring"]): Promise<{ customType: string; content: string; display: boolean }[]> {
	const messages: { customType: string; content: string; display: boolean }[] = [];
	for (const handler of boot(exploring)) {
		const result = (await handler({ systemPromptOptions: { sections: {} } })) as
			| { message?: { customType: string; content: string; display: boolean } }
			| undefined;
		if (result?.message) messages.push(result.message);
	}
	return messages;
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

test("explore mode also lands in the conversation, not only the system prompt", async () => {
	const messages = await collectMessages({ topic: "暗色模式", startedAt: "" });
	assert.equal(messages.length, 1, "one custom message per turn");
	assert.equal(messages[0].customType, "loop-explore");
	assert.ok(messages[0].content.includes("暗色模式"), "topic named");
	assert.equal(messages[0].display, true, "the user sees it too");
});

test("no explore mode means no conversation message", async () => {
	assert.deepEqual(await collectMessages(undefined), []);
});
