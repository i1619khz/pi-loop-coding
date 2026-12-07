/**
 * The reusable single-choice prompt: option, freeform, or cancel.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askChoice } from "../src/ask.ts";

function ctxWith(selectAnswer: string | undefined, inputAnswer?: string) {
	return {
		hasUI: true,
		ui: {
			select: async () => selectAnswer,
			input: async () => inputAnswer,
		},
	};
}

const spec = {
	title: "确认需求",
	message: "我理解你要的是 X",
	options: [
		{ label: "对，开始", description: "按这个理解建目标" },
		{ label: "不对，理解错了", description: "我重新问" },
	],
};

test("returns the chosen option label", async () => {
	const result = await askChoice(ctxWith("不对，理解错了 —— 我重新问"), spec);
	assert.deepEqual(result, { kind: "option", label: "不对，理解错了" });
});

test("returns the user's own words when they pick 自己写", async () => {
	const result = await askChoice(ctxWith("自己写…", "对，但把 X 去掉"), spec);
	assert.deepEqual(result, { kind: "freeform", text: "对，但把 X 去掉" });
});

test("a blank custom answer counts as cancel", async () => {
	const result = await askChoice(ctxWith("自己写…", "   "), spec);
	assert.equal(result, undefined);
});

test("cancel returns undefined", async () => {
	const result = await askChoice(ctxWith(undefined), spec);
	assert.equal(result, undefined);
});

test("no interactive UI returns undefined", async () => {
	const result = await askChoice({ hasUI: false, ui: { select: async () => "x", input: async () => "y" } }, spec);
	assert.equal(result, undefined);
});
