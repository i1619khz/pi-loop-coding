/**
 * inspect-prompt.ts — 取证工具，不是测试。
 *
 * 用真实的 SDK session 加载插件，进探索模式，然后读 session.systemPrompt。
 * 这是模型实际收到的 system prompt —— 之前所有测试都在这里用假 pi 顶掉了，
 * 所以「函数逻辑对」和「功能可用」之间那道缝一直没被验证。
 *
 * 跑法：node scripts/inspect-prompt.ts
 */

import { createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";

// sendUserMessage 是 void 调用的，未处理的 rejection 会静默消失。
process.on("unhandledRejection", (reason) => {
	console.log("⚠️ unhandledRejection:", reason instanceof Error ? reason.message : String(reason));
});

const loader = new DefaultResourceLoader({
	cwd: process.cwd(),
	agentDir: getAgentDir(),
	additionalExtensionPaths: ["./src/index.ts"],
	// 探针：真实 before_agent_start 事件长什么样，看插件到底有没有被调用。
	extensionFactories: [
		(pi) => {
			pi.on("before_agent_start", async (event) => {
				const sections = (event.systemPromptOptions as { sections?: Record<string, string> }).sections ?? {};
				const names = Object.keys(sections);
				console.log(`\n🔔 before_agent_start：${names.length} 个 section`);
				console.log("   有 loop-coding-explore:", names.includes("loop-coding-explore"));
			});
		},
	],
});
await loader.reload();

const { session } = await createAgentSession({
	resourceLoader: loader,
	sessionManager: SessionManager.inMemory(),
});

function report(label: string, prompt: string) {
	const sectionNames = [...prompt.matchAll(/^<([a-z][a-z0-9_-]*)>/gm)].map((m) => m[1]);
	console.log(`\n=== ${label} ===`);
	console.log("段落数:", sectionNames.length);
	console.log("有 loop-coding 段落:", /loop-coding/.test(prompt));
	console.log("有 <explore-mode>:", prompt.includes("<explore-mode"));
	const block = prompt.match(/<explore-mode[\s\S]*?<\/explore-mode>/);
	console.log(block ? `内容:\n${block[0]}` : "（没有找到 explore-mode 段落）");
}

try {
	report("进入探索模式之前", session.systemPrompt);

	session.subscribe((event) => {
		const type = (event as { type?: string }).type ?? "?";
		if (/error|fail/i.test(type)) console.log("⚠️ event:", type, JSON.stringify(event).slice(0, 300));
	});

	// 命令会 sendUserMessage 触发一轮真实模型调用，但那一轮在 prompt() 返回后才
	// 启动 —— 先给它一点时间开始，再等它跑完。
	try {
		await session.prompt("/loop-explore 测试话题");
	} catch (error) {
		console.log("⚠️ prompt 报错:", error instanceof Error ? error.message : String(error));
	}
	await new Promise((resolve) => setTimeout(resolve, 1500));
	try {
		await session.waitForIdle();
	} catch (error) {
		console.log("⚠️ waitForIdle 报错:", error instanceof Error ? error.message : String(error));
	}

	report("进入探索模式之后（run 结束）", session.systemPrompt);

	// 对话流注入：before_agent_start 返回的 custom message 会落进 transcript。
	const custom = session.messages.filter((m) => (m as { customType?: string }).customType === "loop-explore");
	console.log("\n=== 对话流里的探索消息 ===");
	console.log("条数:", custom.length);
	for (const message of custom) {
		const m = message as { content?: unknown; display?: boolean };
		console.log("  display:", m.display, " content:", JSON.stringify(m.content).slice(0, 120));
	}

	// 注入的 sections 作为一条 system message 进 transcript —— 直接看它。
	const systemMessages = session.messages.filter((m) => m.role === "system") as { sections?: Record<string, string> }[];
	console.log("\n=== transcript 里的 system message ===");
	console.log("总消息数:", session.messages.length);
	console.log("角色:", session.messages.map((m) => m.role).join(", "));
	console.log("条数:", systemMessages.length);
	for (const [i, message] of systemMessages.entries()) {
		const names = Object.keys(message.sections ?? {});
		console.log(`  [${i}] sections:`, names.length ? names.join(", ") : "（无）");
		const explore = message.sections?.["loop-coding-explore"];
		if (explore) console.log(`      explore-mode 内容:\n${explore}`);
	}
} finally {
	session.dispose();
}
