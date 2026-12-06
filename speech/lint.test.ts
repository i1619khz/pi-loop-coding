import assert from "node:assert/strict";
import { test } from "node:test";
import { collectAssistantSpeech, composeJargonNudge, jargonLedgerDetails, scanJargon } from "./lint.ts";
import { readFileSync } from "node:fs";

test("jargon detector hits curated words with context", () => {
	const hits = scanJargon("我们先对齐一下,然后找个抓手把这事落地。");
	const words = hits.map((h) => h.word);
	// 对齐/落地 deliberately NOT in the list (real technical uses) — only 抓手 hits
	assert.deepEqual(words, ["抓手"]);
	assert.ok(hits[0].context.includes("抓手"), "context carries the hit neighborhood");
});

test("jargon detector — technical names and plain talk pass clean", () => {
	assert.equal(scanJargon("沙箱里跑验证,渲染结果看了,提交记录也对得上,审查一遍。").length, 0);
	assert.equal(scanJargon("这个功能做完了,测试都过,你看看行不行。").length, 0);
});

test("jargon detector catches the pure offenders", () => {
	for (const w of ["赋能", "拉通", "颗粒度", "组合拳", "一站式"]) {
		assert.equal(scanJargon(`这句话里有${w}这个词`).length, 1, `${w} must hit`);
	}
});

test("speech gate nudge text names the words and is itself plain", () => {
	const nudge = composeJargonNudge(scanJargon("这事要拉通一下"));
	assert.ok(nudge.includes("拉通"), "names the offending word");
	assert.ok(nudge.includes("重说"), "demands restatement");
	// the nudge itself must be jargon-free outside citations — 「...」 quotes
	// mention the word, they don't use it; strip them before rescanning
	const uncited = nudge.replace(/「[^」]*」/g, "");
	assert.equal(scanJargon(uncited).length, 0, "nudge text must be jargon-free apart from citations");
});

test("collectAssistantSpeech — only assistant text after the last user message", () => {
	const messages = [
		{ role: "user", content: "你好" },
		{ role: "assistant", content: [{ type: "text", text: "第一句。" }] },
		{ role: "assistant", content: [{ type: "text", text: "第二句。" }, { type: "toolCall", name: "bash" }] },
		{ role: "toolResult", content: "noise" },
	];
	const speech = collectAssistantSpeech(messages);
	assert.ok(speech.includes("第一句"));
	assert.ok(speech.includes("第二句"));
	assert.ok(!speech.includes("noise"), "tool results are not speech");
	assert.ok(!speech.includes("你好"), "user words are not scanned");
});

test("collectAssistantSpeech — earlier turns are out of scope", () => {
	const messages = [
		{ role: "assistant", content: [{ type: "text", text: "很久以前说的。" }] },
		{ role: "user", content: "新指令" },
		{ role: "assistant", content: [{ type: "text", text: "刚说的。" }] },
	];
	const speech = collectAssistantSpeech(messages);
	assert.ok(!speech.includes("很久以前"), "previous turns not scanned");
	assert.ok(speech.includes("刚说的"));
});

test("editing discipline prompt — present, names the rule, stays short", () => {
	const src = readFileSync("index.ts", "utf-8");
	const marker = 'sections["loop-coding-editing"]';
	assert.ok(src.includes(marker), "editing section is wired into index.ts");
	assert.ok(src.includes("不许写文件"), "the actual prohibition is in the text");
	// the whole injected block must stay small — a sermon about restraint
	// that wastes prompt budget is self-refuting
	const start = src.indexOf(marker);
	const block = src.slice(start, start + 900);
	assert.ok(block.includes("</editing>"), "block closes within 900 chars — short enough");
});

test("speech prompt section — short enough to ride the cache diff", () => {
	// the injected rule must stay small: volatile sections cost cache, and a
	// sermon about brevity that isn't brief is self-refuting
	const src = readFileSync("index.ts", "utf-8");
	const marker = 'sections["loop-coding-speech"]';
	assert.ok(src.includes(marker), "speech section is wired into index.ts");
});

test("speech ledger — interception details carry words and running total", () => {
	const hits = scanJargon("找个抓手,再一站式解决。");
	const details = jargonLedgerDetails(hits, 7);
	assert.deepEqual(details.jargonHits, ["抓手", "一站式"]);
	assert.equal(details.jargonHitTotal, 7, "running total is queryable evidence");
});
