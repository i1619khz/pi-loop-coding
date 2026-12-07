import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReviewPrompt } from "../src/review/reviewer.ts";
import type { Goal } from "../src/state/types.ts";

function fakeGoal(overrides: Partial<Goal> = {}): Goal {
	return {
		id: 1,
		kind: "development",
		title: "t",
		requirement: "r",
		criteria: [{ n: 3, kind: "review", text: "说人话" }],
		criteriaFrozen: true,
		amendments: [],
		status: "active",
		createdAt: "",
		...overrides,
	};
}

test("review prompt includes diff range in branch mode — review judges the PR", () => {
	const prompt = buildReviewPrompt(fakeGoal({ branchMode: true, branchName: "loop/4-x", baseBranch: "main" }), "/p", {
		baseBranch: "main",
		branchName: "loop/4-x",
		diffText: "diff --git a/f b/f\n+added",
	});
	assert.match(prompt, /PR-scoped/);
	assert.match(prompt, /loop\/4-x/);
	assert.match(prompt, /diff --git a\/f b\/f/);
});

test("non-branch mode unchanged — no diff block in prompt", () => {
	const prompt = buildReviewPrompt(fakeGoal(), "/p");
	assert.ok(!prompt.includes("PR-scoped"));
	assert.ok(!prompt.includes("```diff"));
	assert.match(prompt, /Criteria to judge/);
});
