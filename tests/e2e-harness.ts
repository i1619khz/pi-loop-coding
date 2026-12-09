/**
 * e2e-harness.ts — e2e 测试的共享基建。
 *
 * 每个测试一只隔离的真实 session:临时 cwd(插件状态写进去,不污染项目)、
 * 内存 SessionManager、faux 模型。测试只管编排响应和断言行为。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxProvider, registerApiProvider } from "@earendil-works/pi-ai/compat";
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

export interface E2eSession {
	faux: Faux;
	session: AgentSession;
	/** 隔离的临时工作目录 —— 插件的 .loop-coding 写在这里。 */
	cwd: string;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * 起一只装了插件、用 faux 模型的真实 session。
 *
 * 接线三步(探针试出来的,少一步 faux 调用次数就是 0):
 *   1. registerApiProvider 把 faux 的流按 api 名注册进 compat 注册表
 *   2. ModelRuntime.registerNativeProvider 注册 faux 的元数据
 *   3. createAgentSession 同时传 model 和 modelRuntime
 */
export async function bootSession(responses: Parameters<Faux["setResponses"]>[0]): Promise<E2eSession> {
	const cwd = mkdtempSync(join(tmpdir(), "pi-loop-e2e-"));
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
		cwd,
		agentDir: getAgentDir(),
		// 绝对路径:session 的 cwd 是临时目录,相对路径会解析错。
		additionalExtensionPaths: [resolve("src/index.ts")],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(),
		model: faux.getModel(),
		modelRuntime,
	});
	return {
		faux,
		session,
		cwd,
		[Symbol.asyncDispose]: async () => {
			await session.dispose();
			rmSync(cwd, { recursive: true, force: true });
		},
	};
}

/** 把所有文本类 assistant 消息拼起来。 */
export function assistantTexts(session: AgentSession): string[] {
	return session.messages
		.filter((m) => m.role === "assistant")
		.flatMap((m) => (m as AssistantMessage).content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text));
}

export interface ToolResultView {
	toolName: string;
	isError: boolean;
	text: string;
}

/** 取出全部工具结果,摊平成好断言的形状。 */
export function toolResults(session: AgentSession): ToolResultView[] {
	return session.messages
		.filter((m) => m.role === "toolResult")
		.map((m) => {
			const tr = m as { toolName?: string; isError?: boolean; content?: { type: string; text?: string }[] };
			return {
				toolName: tr.toolName ?? "",
				isError: tr.isError ?? false,
				text: tr.content?.find((c) => c.type === "text")?.text ?? "",
			};
		});
}

/** 等一轮跑完。命令 fire-and-forget 启动,先让一拍再转 isIdle。 */
export async function settle(session: AgentSession): Promise<void> {
	await new Promise((r) => setTimeout(r, 120));
	while (!session.isIdle) await new Promise((r) => setTimeout(r, 30));
}

/** 发一条 prompt 并等它跑完。 */
export async function promptAndSettle(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await settle(session);
}

/** 取出所有角色为 user 的消息文本(含斜杠命令触发的那条)。 */
export function userTexts(session: AgentSession): string[] {
	return session.messages
		.filter((m) => m.role === "user")
		.map((m) => {
			const u = m as { content?: string | { type: string; text?: string }[] };
			if (typeof u.content === "string") return u.content;
			return u.content?.find((c) => c.type === "text")?.text ?? "";
		});
}

/** 取出自定义消息(探索模式注入的那种)。 */
export function customMessages(session: AgentSession): { customType: string; content: string }[] {
	return session.messages
		.filter((m) => (m as { role?: string }).role === "custom")
		.map((m) => {
			const c = m as { customType?: string; content?: string | { type: string; text?: string }[] };
			const text = typeof c.content === "string" ? c.content : (c.content?.find((x) => x.type === "text")?.text ?? "");
			return { customType: c.customType ?? "", content: text };
		});
}
