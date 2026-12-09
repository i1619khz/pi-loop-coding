/**
 * e2e.test.ts — 通过官方 SDK 起真实 pi session 的端到端测试。
 *
 * 和纯函数单测的本质区别:这里跑的是真装配 —— 真实扩展加载、真实工具注册、
 * 真实 agent loop、真实 transcript。模型用 pi-ai 官方的 fauxProvider 顶替,
 * 它按 api 名注册流式实现,不走网络、不要凭据,所以能进 verify.mjs 每轮跑。
 *
 * 基建在 e2e-harness.ts:每只 session 用隔离的临时 cwd,插件状态不写进项目。
 * 多轮脚本编排:faux 的响应队列按顺序消费,一次 prompt 里模型可以连续调多次
 * 工具,agent loop 驱动整个链条 —— 整条 goal 生命周期可以一次跑完。
 */

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { bootSession, customMessages, promptAndSettle, settle, toolResults, userTexts } from "./e2e-harness.ts";

test("faux 模型能驱动真实 session 跑完一轮", async () => {
	await using s = await bootSession([fauxAssistantMessage("收到。")]);
	await promptAndSettle(s.session, "说点什么");
	assert.ok(s.faux.state.callCount >= 1, "faux 应该被调用");
	const roles = s.session.messages.map((m) => m.role);
	assert.ok(roles.includes("system"));
	assert.ok(roles.includes("user"));
	assert.ok(roles.includes("assistant"));
	const a = s.session.messages.find((m) => m.role === "assistant") as { stopReason?: string } | undefined;
	assert.equal(a?.stopReason, "stop");
});

// ── 写闸(覆盖原 intent_writegate + integration_wiring 的写闸用例) ──

test("写闸:没有激活 goal 时模型调 edit 被拦截,文件不落盘", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("edit", { i: "测试写闸", path: "E2E-WRITE.txt", edits: [{ oldText: "", newText: "x" }] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("做完了"),
	]);
	await promptAndSettle(s.session, "写一个文件");
	const results = toolResults(s.session);
	const editResult = results.find((r) => r.toolName === "edit");
	assert.ok(editResult, "edit 应该被执行一次");
	assert.equal(editResult.isError, true, "写闸拦截应该返回错误");
	assert.match(editResult.text, /拦下了|没有激活的 goal/, "拦截信息应该是写闸的中文提示");
	assert.ok(!existsSync(join(s.cwd, "E2E-WRITE.txt")), "文件绝不能落盘");
});

test("写闸:没有激活 goal 时模型调 write 同样被拦截", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("write", { i: "测试写闸", path: "E2E-WRITE.txt", content: "x" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("做完了"),
	]);
	await promptAndSettle(s.session, "写一个文件");
	const writeResult = toolResults(s.session).find((r) => r.toolName === "write");
	assert.ok(writeResult, "write 应该被执行");
	assert.equal(writeResult.isError, true);
	assert.match(writeResult.text, /没有激活的 goal/);
	assert.ok(!existsSync(join(s.cwd, "E2E-WRITE.txt")), "write 也不能落盘");
});

test("写闸:read 不受写闸影响,没有 goal 也能读", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("read", { i: "读文件", path: "probe.txt" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("读完了"),
	]);
	writeFileSync(join(s.cwd, "probe.txt"), "内容");
	await promptAndSettle(s.session, "读一下 probe.txt");
	const readResult = toolResults(s.session).find((r) => r.toolName === "read");
	assert.ok(readResult, "read 应该被执行");
	assert.equal(readResult.isError, false, "写闸只拦改动,不拦读");
	assert.match(readResult.text, /内容/, "读到的是真文件内容");
});

// ── goal 生命周期:整条链在真实 session 里跑完 ──

test("激活时没带第一批步骤,目标停在草稿", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("loop", { action: "create_goal", title: "测试目标", requirement: "r" }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(fauxToolCall("loop", { action: "activate_goal", criteria: ["a", "b", "c"], verifyCommand: ["node", "x"] }), {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage(fauxToolCall("loop", { action: "get_status" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("收尾"),
	]);
	await promptAndSettle(s.session, "建目标并激活");
	const results = toolResults(s.session);
	const activated = results[1];
	assert.match(activated.text, /第一批步骤/, "激活应该被拒");
	const status = results[2];
	assert.match(status.text, /\[draft\]/, `目标必须还是草稿,实际:${status.text}`);
});

test("完整开发流程:建目标、激活、干活、关闭,不带验收项也能关", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("loop", { action: "create_goal", title: "开发", requirement: "r" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			fauxToolCall("loop", {
				action: "activate_goal",
				criteria: ["a", "b", "c"],
				verifyCommand: ["node", "-e", "process.exit(0)"],
				todos: ["干活"],
				branchMode: false,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("loop", { action: "start_todo", id: 1 }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("loop", { action: "verify" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("loop", { action: "complete_todo", id: 1 }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("loop", { action: "close_goal" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("全部做完"),
	]);
	await promptAndSettle(s.session, "走完整条开发流程");
	const results = toolResults(s.session);
	assert.match(results[0].text, /目标草稿 #\d+ 建好了/, "建目标");
	assert.match(results[1].text, /目标已激活/, "激活");
	assert.match(results[3].text, /验证通过/, "verify 通过");
	assert.match(results[4].text, /步骤 #1 完成/, "完成步骤 —— verify 算干活,不会被回填闸拦");
	const closed = results[5];
	assert.match(closed.text, /完成/, `不带验收项也应该能关闭,实际:${closed.text}`);
});

test("纯字符串 criteria 由插件补齐序号和 machine 类型", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("loop", { action: "create_goal", title: "t", requirement: "r" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			fauxToolCall("loop", {
				action: "activate_goal",
				criteria: ["类型检查通过", "测试全过", "lint 干净"],
				verifyCommand: ["node", "x"],
				todos: ["干活"],
				branchMode: false,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("loop", { action: "get_status" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("收尾"),
	]);
	await promptAndSettle(s.session, "激活");
	const status = toolResults(s.session)[2];
	assert.match(status.text, /1\. \[machine\] 类型检查通过/, `序号和类型应该被插件补齐,实际:${status.text}`);
});

test("create_goal 不带理解重述字段也能建", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(fauxToolCall("loop", { action: "create_goal", title: "t", requirement: "r" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("收尾"),
	]);
	await promptAndSettle(s.session, "建目标");
	assert.match(toolResults(s.session)[0].text, /目标草稿 #\d+ 建好了/, "可选字段不是必填");
});

test("手工建验收目标:没带试做清单被拒,带了就能建", async () => {
	await using s = await bootSession([
		fauxAssistantMessage(
			fauxToolCall("loop", { action: "create_goal", kind: "acceptance", title: "验收", requirement: "用户逐条试用" }),
			{
				stopReason: "toolUse",
			},
		),
		fauxAssistantMessage(
			fauxToolCall("loop", {
				action: "create_goal",
				kind: "acceptance",
				title: "验收",
				requirement: "用户逐条试用",
				todos: ["没目标时改文件 → 看到拒绝提示"],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("loop", { action: "get_status" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("收尾"),
	]);
	await promptAndSettle(s.session, "建验收目标");
	const results = toolResults(s.session);
	assert.match(results[0].text, /试做清单/, "没带清单应该被拒");
	assert.match(results[1].text, /验收目标 #\d+ 建好了/, "带了清单就能建");
	assert.match(results[2].text, /没目标时改文件/, "状态里能看到验收条目");
});

// ── 探索模式:从用户敲命令到模型被拒,整条链 ──

test("探索模式:命令把话题变成用户消息,写动作被拒,读动作放行", async () => {
	await using s = await bootSession([
		fauxAssistantMessage("我们来讨论暗色模式"),
		// 探索模式下模型试图干各种写动作,全部应该被拒
		fauxAssistantMessage(fauxToolCall("loop", { action: "create_goal", title: "x", requirement: "r" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("loop", { action: "add_todos", todos: ["x"] }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("loop", { action: "get_status" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("被拒了,继续讨论"),
	]);
	// 用户敲命令进探索模式 —— prompt 遇到 / 开头会先当扩展命令执行
	await s.session.prompt("/loop-explore 暗色模式");
	await settle(s.session);
	assert.ok(userTexts(s.session).includes("暗色模式"), "话题应该变成一条用户消息,不用用户说两遍");
	assert.ok(
		customMessages(s.session).some((c) => c.customType === "loop-explore"),
		"探索状态应该以 custom 消息注入对话",
	);

	await promptAndSettle(s.session, "现在帮我建目标、加todo");
	const results = toolResults(s.session);
	assert.ok(
		results.some((r) => /还在探索模式/.test(r.text)),
		`探索模式下写动作应该被拒,实际:${results.map((r) => r.text.slice(0, 40)).join(" | ")}`,
	);
	// 读动作放行
	const statusResult = results[results.length - 1];
	assert.doesNotMatch(statusResult.text, /还在探索模式/, "get_status 是读动作,不该被拦");
});

test("不在探索模式时,对话里没有注入消息", async () => {
	await using s = await bootSession([fauxAssistantMessage("好")]);
	await promptAndSettle(s.session, "你好");
	assert.equal(customMessages(s.session).filter((c) => c.customType === "loop-explore").length, 0, "不在探索模式就不该有注入");
});

test("探索状态不进系统提示词,只在对话流里", async () => {
	// 系统提示词在上下文最前面,会被后面的内容淹没 —— 所以探索状态只走对话流。
	await using s = await bootSession([fauxAssistantMessage("讨论")]);
	await s.session.prompt("/loop-explore 暗色模式");
	await settle(s.session);
	assert.ok(!s.session.systemPrompt.includes("explore-mode"), "系统提示词不该带 explore-mode");
	assert.ok(
		customMessages(s.session).some((c) => c.customType === "loop-explore"),
		"对话流里必须有注入",
	);
});

test("F5 的机制:空闲时发隐藏继续消息能触发一轮", async () => {
	// F5 的 handler 本身只有「空闲判断 + 发消息」两个动作,空闲判断是 pi 自己的 isIdle,
	// 真正属于这个插件的行为是:那条隐藏的 loop-continue 消息得能启动一轮。
	// 这一步走的就是 handler 里调用的同一个公开 API。
	await using s = await bootSession([fauxAssistantMessage("继续输出")]);
	await s.session.sendCustomMessage({ customType: "loop-continue", content: "继续", display: false }, { triggerTurn: true });
	await settle(s.session);
	assert.ok(s.faux.state.callCount >= 1, "隐藏消息应该能启动一轮 —— F5 的有效性全靠它");
	assert.ok(
		customMessages(s.session).some((c) => c.customType === "loop-continue"),
		"loop-continue 消息应该进 transcript(模型看得到,界面不显示)",
	);
});

test("未注册的命令不拦截,直接落到模型", async () => {
	// /loop-judge 已经被删了 —— 发它应该像普通文本一样送到模型,faux 照常应答。
	await using s = await bootSession([fauxAssistantMessage("我不太明白这个命令")]);
	await promptAndSettle(s.session, "/loop-judge");
	assert.ok(s.faux.state.callCount >= 1, "未注册命令应该穿透到模型");
	const userMsg = userTexts(s.session).join(" ");
	assert.match(userMsg, /loop-judge/, "原文应该出现在用户消息里");
});

test("注册过的命令各自拦截,不穿透到模型", async () => {
	// 行为式验证:已注册命令被扩展层拦截执行,faux 调用次数不增长;
	// 没注册的才穿透到模型。这比数 registerCommand 调用次数更接近用户实际。
	await using s = await bootSession([fauxAssistantMessage("穿透了")]);
	for (const cmd of ["/loop", "/loop-pass 1", "/loop-fail 1 x", "/loop-close", "/loop-quick", "/loop-drop 1", "/loop-gap"]) {
		await s.session.prompt(cmd);
		await settle(s.session);
		assert.equal(s.faux.state.callCount, 0, `${cmd} 应该被命令层拦截,不该穿透到模型`);
	}
	// /loop-explore 是特例:它被命令层拦截,但 handler 会把话题作为用户消息发给模型,
	// 所以 faux 恰好被调用一次,而不是零次 —— 这正是「一条命令开启讨论」的设计。
	await s.session.prompt("/loop-explore t");
	await settle(s.session);
	assert.equal(s.faux.state.callCount, 1, "loop-explore 拦截后只把话题发给模型一次");
	assert.ok(userTexts(s.session).includes("t"), "话题应该是用户消息,不是穿透的原文");
});
