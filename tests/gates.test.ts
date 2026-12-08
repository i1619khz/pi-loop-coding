/**
 * The periodic report gate: silence while working is the old failure mode.
 * After REPORT_GAP actions without a word, the next tool call is blocked
 * once and the model is asked to say what it is doing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_REPORT_GAP, shouldReport } from "../src/gates.ts";

test("a quiet stretch under the gap passes", () => {
	assert.equal(shouldReport(0, 0), false);
	assert.equal(shouldReport(DEFAULT_REPORT_GAP - 1, 0), false);
});

test("the gap itself trips the gate", () => {
	assert.equal(shouldReport(DEFAULT_REPORT_GAP, 0), true);
	assert.equal(shouldReport(DEFAULT_REPORT_GAP + 5, 0), true);
});

test("speaking resets the counter", () => {
	// spoke at action 10; 8 more actions later it trips again
	assert.equal(shouldReport(10 + DEFAULT_REPORT_GAP - 1, 10), false);
	assert.equal(shouldReport(10 + DEFAULT_REPORT_GAP, 10), true);
});

test("a custom gap changes when the gate trips", () => {
	assert.equal(shouldReport(11, 0, 12), false);
	assert.equal(shouldReport(12, 0, 12), true);
	assert.equal(shouldReport(3, 0, 3), true, "a tiny gap trips early");
});
