/**
 * pi-loop-coding — plain-speech lint.
 *
 * Original work. Small by design: a tight, high-precision jargon list, no
 * pattern cleverness. Every entry must be a word no honest technical
 * conversation needs — false positives cost a whole turn, misses cost a
 * glance. When in doubt, leave it out; the user is the final judge anyway.
 */

/**
 * Curated jargon: internet-business cant and translationese that carry no
 * meaning a plain word couldn't carry. Additions require the same bar:
 * no legitimate technical use exists.
 */
export const JARGON_WORDS: readonly string[] = [
	"抓手",
	"赋能",
	"拉通",
	"颗粒度",
	"组合拳",
	"心智",
	"痒点",
	"引爆",
	"操盘",
	"一站式",
];

// 刻意不收的词,因为有正经技术用法,冤判一次就白耗一轮:
// 闭环(控制论术语)、链路(调用链是实义)、对齐(对齐内存/字节是实义)、
// 端到端(端到端测试是术语)、落地(在说话语境里虽是黑话但误伤面太大)。
// 这些靠用户眼睛抓,不靠词表。

/**
 * Words that look like jargon but are real technical names here — kept as an
 * explicit exemption list so future additions can check against it. Currently
 * informational only; the lint is a plain substring scan of JARGON_WORDS and
 * none of these collide. (沙箱/渲染/提交/审查 are simply absent from the list.)
 */
export const TECHNICAL_EXEMPTIONS: readonly string[] = ["沙箱", "渲染", "提交", "审查"];

export interface JargonHit {
	word: string;
	index: number;
	/** The sentence fragment around the hit, for the rewrite prompt. */
	context: string;
}

/**
 * Mask quoted spans before scanning: words inside 「」""'' or “” are
 * citations, not usage — quoting the rule book to a user is exactly how the
 * mechanism explains itself, and the gate firing on that is the false
 * positive we watched happen live. Indices are preserved by replacing with
 * spaces, so hit positions still point at the original text.
 */
export function maskCitations(text: string): string {
	return text.replace(/「[^」]*」|"[^"]*"|'[^']*'|“[^”]*”/g, (m) => " ".repeat(m.length));
}

/**
 * Scan assistant-visible text for jargon. Citations are exempt; only bare
 * usage counts. Returns hits in first-appearance order, one per distinct
 * word. Pure and exported for tests.
 */
export function scanJargon(text: string): JargonHit[] {
	const hits: JargonHit[] = [];
	const masked = maskCitations(text);
	for (const word of JARGON_WORDS) {
		const index = masked.indexOf(word);
		if (index === -1) continue;
		const start = Math.max(0, index - 12);
		const end = Math.min(text.length, index + word.length + 12);
		hits.push({ word, index, context: text.slice(start, end) });
	}
	return hits.sort((a, b) => a.index - b.index);
}

/**
 * The nudge text when jargon is found — plain language itself, or it has no
 * business policing anyone's speech.
 */
export function composeJargonNudge(hits: JargonHit[]): string {
	const list = hits.map((h) => `「${h.word}」`).join("、");
	return (
		`Your last reply used jargon: ${list}. ` +
		`Those words don't say anything plain — say the same thing again in plain words. ` +
		`Requirements: none of those words may appear in the rewrite, and the meaning stays intact.`
	);
}

/**
 * Collect assistant-visible text produced since the last user message —
 * the "what I just said" corpus the gate scans. Messages arrive as the
 * conversation list from event.context.contextMessages; roles are the only
 * thing we depend on.
 */
export function collectAssistantSpeech(messages: Array<{ role?: string; content?: unknown }>): string {
	// The window boundary is the last message that starts a new reply: a
	// user message OR a custom message. The gate's own nudge is a custom
	// message (role "custom", not "user" — verified in pi's messages.d.ts),
	// so without counting custom the offending text stays in-window forever
	// and every rewrite re-trips the gate — a deadlock we watched live: the
	// max-2-escapes valve had to kill a gate that couldn't be satisfied.
	let lastUserIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const role = messages[i]?.role;
		if (role === "user" || role === "custom") {
			lastUserIndex = i;
			break;
		}
	}
	const chunks: string[] = [];
	for (const m of messages.slice(lastUserIndex + 1)) {
		if (m?.role !== "assistant") continue;
		const content = m.content;
		if (typeof content === "string") chunks.push(content);
		else if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
					const t = (part as { text?: unknown }).text;
					if (typeof t === "string") chunks.push(t);
				}
			}
		}
	}
	return chunks.join("\n");
}

/**
 * The prompt section text: a fixed short principle plus, only after actual
 * use, the names of the words the assistant has been caught using. The word
 * list itself is data for the scanner — injecting it wholesale would charge
 * every turn for a maybe-never event; naming-after-use charges only real
 * offenders, and names them precisely. Pure and exported for tests.
 */
export function composeSpeechPrompt(memoWords: readonly string[]): string {
	const memo = memoWords.length > 0 ? `You've used these banned words before: ${memoWords.map((w) => `「${w}」`).join("")} — don't use them again. ` : "";
	// Principles distilled from MrGeDiao/shuorenhua (去 AI 味 skill): the
	// word list can't be the whole game — a word is empty or fine depending on
	// whether it does work in the sentence. Three failures the user has called
	// out live: industry jargon, stiff translation-coinage (台账/孤儿步骤),
	// and self-minted metaphors (闸/账本). The test that catches all three at
	// writing time: would a non-technical person get it in one hearing?
	return (
		"<speech>\n" +
		"Talk to the user in plain, everyday Chinese — concrete and direct, no fancy-sounding filler words. " +
		"Before using a word, ask what the thing itself is and say it the most ordinary way; never translate an English term into a coinage nobody says (like 台账), never invent your own metaphors. " +
		"A word is wrong when it does no work in the sentence — judge by meaning, not by a list. " +
		memo +
		"Your words get checked before you finish; banned words mean you say it again.\n" +
		"</speech>"
	);
}

/**
 * Scan several labeled fields at once — the tool-entry lint. Goal titles,
 * requirements, criteria, and todo texts are not dead strings: they get
 * injected back into the model's prompt every turn, so jargon written there
 * becomes a self-read incantation. This gate refuses them at the door,
 * citation exemption included, and names the exact field so the rewrite
 * knows where to aim. Pure and exported for tests.
 */
export function scanJargonFields(fields: Array<[label: string, text: string]>): Array<{ label: string; hits: JargonHit[] }> {
	const out: Array<{ label: string; hits: JargonHit[] }> = [];
	for (const [label, text] of fields) {
		if (!text) continue;
		const hits = scanJargon(text);
		if (hits.length > 0) out.push({ label, hits });
	}
	return out;
}

/** Compose the refusal message for jargon-contaminated tool input. */
export function composeInputRefusal(results: Array<{ label: string; hits: JargonHit[] }>): string {
	const parts = results.map((r) => `${r.label}: ${r.hits.map((h) => `「${h.word}」`).join("")}`).join("; ");
	return (
		`jargon in what you tried to write down — ${parts}. ` +
		`These words will be re-injected into my own prompt every turn, so they must be plain. ` +
		`Rewrite without them and call again; if the user used the word, cite it in 「」 as a quote, don't adopt it.`
	);
}

/**
 * Ledger payload for one jargon interception — what lands in the entry's
 * details, queryable when anyone asks "how often does this thing still talk
 * cant". Pure and exported for tests.
 */
export function jargonLedgerDetails(hits: JargonHit[], hitTotal: number): { jargonHits: string[]; jargonHitTotal: number } {
	return { jargonHits: hits.map((h) => h.word), jargonHitTotal: hitTotal };
}
