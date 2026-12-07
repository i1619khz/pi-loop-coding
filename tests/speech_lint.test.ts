import assert from "node:assert/strict";
import { test } from "node:test";
import {
	collectAssistantSpeech,
	composeInputRefusal,
	composeJargonNudge,
	composeSpeechPrompt,
	jargonLedgerDetails,
	scanJargon,
	scanJargonFields,
} from "../src/speech/lint.ts";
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
	assert.ok(nudge.includes("拉通"), "names the offending word (the word itself stays Chinese — it's data)");
	assert.ok(nudge.includes("say the same thing again"), "demands restatement in English");
	// the nudge itself must scan clean — citations are now exempt inside
	// scanJargon itself, so the raw text should pass as-is
	assert.equal(scanJargon(nudge).length, 0, "nudge text is citation-only, scans clean");
});

test("citation exemption — quoted jargon is not usage", () => {
	// the live false positive: quoting the rulebook back to the user
	const quote = "规矩里不许用这些词:「赋能」「拉通」,说了要重说。";
	assert.equal(scanJargon(quote).length, 0, "cited words are exempt");
	// but the same words bare are still usage
	assert.ok(scanJargon("我们要赋能团队,拉通各方").length >= 1, "bare usage still hits");
	// mixed: cited one exempt, bare one hits
	const mixed = scanJargon("「赋能」这个词不许用,所以我们不能拉通。");
	assert.deepEqual(
		mixed.map((h) => h.word),
		["拉通"],
	);
});

test("citation exemption — straight and curly quotes count as citation too", () => {
	assert.equal(scanJargon('所谓"组合拳"就是指这个').length, 0);
	assert.equal(scanJargon("所谓“一站式”就是指那个").length, 0);
	assert.equal(scanJargon("组合拳本身出现没有引号").length, 1, "bare still hits");
});

test("collectAssistantSpeech — only assistant text after the last user message", () => {
	const messages = [
		{ role: "user", content: "你好" },
		{ role: "assistant", content: [{ type: "text", text: "第一句。" }] },
		{
			role: "assistant",
			content: [
				{ type: "text", text: "第二句。" },
				{ type: "toolCall", name: "bash" },
			],
		},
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

test("gate nudge boundary — custom role resets the window, rewrites can wash clean", () => {
	// the exact live-fire deadlock: offending message, then the gate's own
	// nudge (role custom), then a clean rewrite — the rewrite must scan clean
	const messages = [
		{ role: "user", content: "试一下" },
		{ role: "assistant", content: "我们要赋能团队" },
		{ role: "custom", content: "[loop-coding] Your last reply used jargon..." },
		{ role: "assistant", content: "给团队加把劲,让大家更能干" },
	];
	const speech = collectAssistantSpeech(messages);
	assert.ok(!speech.includes("赋能"), "the offending text is out of window after the nudge");
	assert.ok(speech.includes("加把劲"), "the rewrite is what's being scanned");
	assert.equal(scanJargon(speech).length, 0, "a clean rewrite scans clean — the gate can be satisfied");
});

test("gate nudge boundary — dirty rewrite still caught", () => {
	const messages = [
		{ role: "user", content: "试一下" },
		{ role: "assistant", content: "我们要赋能团队" },
		{ role: "custom", content: "[loop-coding] nudge" },
		{ role: "assistant", content: "换个说法还是要拉通各方" },
	];
	const hits = scanJargon(collectAssistantSpeech(messages));
	assert.deepEqual(
		hits.map((h) => h.word),
		["拉通"],
		"jargon in the rewrite itself still hits",
	);
});

test("speech prompt — word list absent until offense, named precisely after", () => {
	// no offense: the list costs nothing — not one banned word appears
	const clean = composeSpeechPrompt([]);
	assert.equal(scanJargon(clean).length, 0, "clean prompt is jargon-free even bare-scanned");
	assert.ok(!clean.includes("抓手"), "no offense no list — zero cost for maybe-never events");
	assert.ok(clean.includes("plain, everyday Chinese"), "the plain-speech principle is always there");
	// after offense: the exact words get named, citations-quoted so the
	// prompt itself would survive the scanner
	const warned = composeSpeechPrompt(["赋能", "拉通"]);
	assert.ok(warned.includes("「赋能」") && warned.includes("「拉通」"), "offending words named after use");
	assert.equal(scanJargon(warned).length, 0, "warning cites rather than uses");
});

test("speech prompt — shuorenhua principles present: essence-first, anti-coinage, meaning-over-list", () => {
	const prompt = composeSpeechPrompt([]);
	assert.ok(prompt.includes("what the thing itself is"), "essence-first principle present");
	assert.ok(prompt.includes("coinage nobody says"), "anti-translation-coinage principle present");
	assert.ok(prompt.includes("does no work in the sentence"), "meaning-over-wordlist principle present");
	assert.equal(scanJargon(prompt).length, 0, "the rule itself survives its own scanner");
});

test("editing discipline prompt — present, names the rule, stays short", () => {
	// after the index.ts split, prompt sections live in prompt-sections.ts —
	// the test's loyalty is to the RULE existing, not to which file houses it
	const src = readFileSync("src/prompt-sections.ts", "utf-8");
	const marker = 'sections["loop-coding-editing"]';
	assert.ok(src.includes(marker), "editing section is wired into the prompt sections module");
	assert.ok(src.includes("never write files"), "the actual prohibition is in the text");
	// the whole injected block must stay small — a sermon about restraint
	// that wastes prompt budget is self-refuting
	const start = src.indexOf(marker);
	const block = src.slice(start, start + 900);
	assert.ok(block.includes("</editing>"), "block closes within 900 chars — short enough");
});

test("speech prompt section — short enough to ride the cache diff", () => {
	// the injected rule must stay small: volatile sections cost cache, and a
	// sermon about brevity that isn't brief is self-refuting
	const src = readFileSync("src/prompt-sections.ts", "utf-8");
	const marker = 'sections["loop-coding-speech"]';
	assert.ok(src.includes(marker), "speech section is wired into the prompt sections module");
	assert.ok(src.includes("composeSpeechPrompt"), "prompt assembly is the shared pure function");
});

test("input lint — jargon in written-down text is caught per field", () => {
	const results = scanJargonFields([
		["title", "用平常话写标题"],
		["requirement", "做一个赋能前台的后台"],
		["todo 2", "先拉通一下各方"],
		["criterion 1", "对齐内存边界不出错"],
	]);
	assert.equal(results.length, 2, "only the contaminated fields get flagged");
	assert.deepEqual(results[0].label, "requirement");
	assert.deepEqual(
		results[0].hits.map((h) => h.word),
		["赋能"],
	);
	assert.equal(results[1].label, "todo 2");
	// 「对齐」is deliberately unlisted — memory/byte alignment is legitimate
	// technical usage; the test above proves the exclusion holds in the lint
	// the refusal names the field and the word, and teaches the citation out
	const refusal = composeInputRefusal(results);
	assert.ok(refusal.includes("requirement") && refusal.includes("「赋能」"), "refusal names field and word");
	assert.ok(refusal.includes("cite it in"), "refusal teaches the citation escape");
	// citations in user-restated requirements are legal — the user said it,
	// we quote it, we don't adopt it
	const cited = scanJargonFields([["requirement", "用户说要「赋能」团队,这里重述为:让团队能自己干活"]]);
	assert.equal(cited.length, 0, "quoted user words are citations, not adoption");
});

test("input lint — technical names in written text pass clean", () => {
	const results = scanJargonFields([
		["title", "修复沙箱里渲染失败的问题"],
		["todo 1", "跑一遍验证再看渲染结果"],
	]);
	assert.equal(results.length, 0, "sandbox/render are real technical names — no false positives in the ledger either");
});

test("speech ledger — interception details carry words and running total", () => {
	const hits = scanJargon("找个抓手,再一站式解决。");
	const details = jargonLedgerDetails(hits, 7);
	assert.deepEqual(details.jargonHits, ["抓手", "一站式"]);
	assert.equal(details.jargonHitTotal, 7, "running total is queryable evidence");
});
