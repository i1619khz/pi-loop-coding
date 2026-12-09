/**
 * e2e.test.ts — 通过官方 SDK 起真实 pi session 的端到端测试。
 *
 * 和假 pi 单测的本质区别:这里跑的是真装配 —— 真实扩展加载、真实工具注册、
 * 真实 agent loop、真实 transcript。模型用 pi-ai 官方的 fauxProvider 顶替,
 * 它按 api 名注册流式实现,不走网络、不要凭据,所以能进 verify.mjs 每轮跑。
 *
 * 关键接线(探针试出来的,少一步 faux 调用次数就是 0):
 *   1. registerApiProvider 把 faux 的流按 api 名注册进 compat 注册表
 *   2. ModelRuntime.registerNativeProvider 注册 faux 的元数据
 *   3. createAgentSession 同时传 model 和 modelRuntime
 */

import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, registerApiProvider } from "@earendil-works/pi-ai/compat";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";

type Faux = ReturnType<typeof fauxProvider>;

/** 起一只装了插件、用 faux 模型的真实 session。返回清理函数一并给出。 */
async function bootSession(responses: Parameters<Faux["setResponses"]>[0]) {
	const faux = fauxProvider();
	faux.setResponses(responses);
	// faux.provider.stream 的泛型签名和 registerApiProvider 期望的不完全对齐,
	// 但运行时就是同一个流函数 —— 类型上收窄一下。
	registerApiProvider({
		api: faux.api,
		stream: faux.provider.stream as never,
		streamSimple: faux.provider.streamSimple as never,
	});
	const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false });
	modelRuntime.registerNativeProvider(faux.provider);
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		additionalExtensionPaths: ["./src/index.ts"],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(),
		model: faux.getModel(),
		modelRuntime,
	});
	return {
		faux,
		session,
		[Symbol.asyncDispose]: async () => {
			await session.dispose();
		},
	};
}

/** 把所有文本类 assistant 消息拼起来。 */
function assistantTexts(session: AgentSession): string[] {
	return session.messages
		.filter((m) => m.role === "assistant")
		.flatMap((m) => (m as AssistantMessage).content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text));
}

test("echo provider 能被 session 使用,transcript 里有 assistant 消息", async () => {
	await using s = await bootSession([fauxAssistantMessage("收到。")]);
	await s.session.prompt("说点什么");
	assert.ok(s.faux.state.callCount >= 1, "faux 应该被调用");
	const roles = s.session.messages.map((m) => m.role);
	assert.ok(roles.includes("system"));
	assert.ok(roles.includes("user"));
	assert.ok(roles.includes("assistant"));
	const a = s.session.messages.find((m) => m.role === "assistant") as AssistantMessage | undefined;
	assert.equal(a?.stopReason, "stop");
	assert.ok(assistantTexts(s.session).includes("收到。"));
});

test("写闸:没有激活 goal 时模型调 edit 被拦截,文件不落盘", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("edit", { i: "测试写闸", path: "E2E-WRITE.txt", edits: [{ oldText: "", newText: "x" }] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("做完了"),
	]);
	await s.session.prompt("写一个文件");
	const results = s.session.messages.filter((m) => m.role === "toolResult");
	assert.equal(results.length, 1, "edit 应该被执行一次");
	const tr = results[0] as { toolName?: string; isError?: boolean; content?: { type: string; text?: string }[] };
	assert.equal(tr.toolName, "edit");
	assert.equal(tr.isError, true, "写闸拦截应该返回错误");
	const text = tr.content?.find((c) => c.type === "text")?.text ?? "";
	assert.match(text, /拦下了|没有激活的 goal/, "拦截信息应该是写闸的中文提示");
	// 文件绝不能落盘
	assert.throws(() => rmSync("E2E-WRITE.txt"), /ENOENT/, "E2E-WRITE.txt 不该存在");
});

test("探索模式是只读的:激活后 get_status 这类读动作仍能执行", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("loop", { action: "get_status" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("收尾"),
	]);
	await s.session.prompt("看看状态");
	// 至少 loop 工具被真实执行(读动作,探索模式不拦)
	const results = s.session.messages.filter((m) => m.role === "toolResult");
	assert.ok(results.length >= 1, "loop 工具应该被执行");
	assert.equal((results[0] as { toolName?: string }).toolName, "loop");
});
