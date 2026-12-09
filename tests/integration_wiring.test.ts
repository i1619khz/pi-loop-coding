/**
 * Integration wiring — the tests that were missing the first time around.
 * The unit tests proved the wrapper *can* block; these prove the real
 * assembly actually passes the gate to edit/write, and that a refused
 * activation leaves the goal as a draft instead of freezing it active.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import loopCoding from "../src/index.ts";

interface RegisteredTool {
	name: string;
	execute: (...args: any[]) => Promise<any>;
}

type ShortcutHandler = (ctx: any) => void | Promise<void>;

function boot(): {
	tools: RegisteredTool[];
	commands: string[];
	shortcuts: Map<string, { description?: string; handler: ShortcutHandler }>;
	sentMessages: { customType: string; content: string; display: boolean }[];
	userMessages: string[];
	commandHandlers: Map<string, (args: string, ctx: unknown) => Promise<void>>;
} {
	const tools: RegisteredTool[] = [];
	const commands: string[] = [];
	const shortcuts = new Map<string, { description?: string; handler: ShortcutHandler }>();
	const sentMessages: { customType: string; content: string; display: boolean }[] = [];
	const userMessages: string[] = [];
	const commandHandlers = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
	const fakePi = {
		registerTool: (t: RegisteredTool) => tools.push(t),
		registerToolRenderer: () => {},
		on: () => {},
		registerCommand: (name: string, options?: { handler?: (args: string, ctx: unknown) => Promise<void> }) => {
			commands.push(name);
			if (options?.handler) commandHandlers.set(name, options.handler);
		},
		registerShortcut: (key: string, options: { description?: string; handler: ShortcutHandler }) => shortcuts.set(key, options),
		sendMessage: (message: { customType: string; content: string; display: boolean }) => sentMessages.push(message),
		sendUserMessage: (content: string) => userMessages.push(content),
		exec: async () => ({ code: 0, stdout: "", stderr: "", truncated: false, killed: false }),
		appendEntry: () => {},
	};
	loopCoding(fakePi as never);
	return { tools, commands, shortcuts, sentMessages, userMessages, commandHandlers };
}

test("real assembly: no active goal refuses edit and write", async () => {
	const { tools } = boot();
	const edit = tools.find((t) => t.name === "edit");
	const write = tools.find((t) => t.name === "write");
	assert.ok(edit && write, "edit and write registered");

	const editResult = await edit.execute("id", { i: "改文件:测试", path: "x.ts", oldText: "a", newText: "b" }, undefined, undefined, {
		cwd: process.cwd(),
	});
	assert.equal(editResult.isError, true, "edit must be refused with no goal");
	assert.match(String(editResult.content?.[0]?.text), /没有激活的 goal/);

	const writeResult = await write.execute("id", { i: "写文件:测试", path: "x.ts", content: "x" }, undefined, undefined, {
		cwd: process.cwd(),
	});
	assert.equal(writeResult.isError, true, "write must be refused with no goal");
	assert.match(String(writeResult.content?.[0]?.text), /没有激活的 goal/);
});

test("real assembly: a refused activation leaves the goal as a draft", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");

	await loop.execute(
		"id",
		{ action: "create_goal", title: "测试目标", requirement: "验证激活失败", understood: "验证激活失败", notDoing: "不改代码" },
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	const refused = await loop.execute(
		"id",
		{
			action: "activate_goal",
			criteria: [
				{ n: 1, kind: "machine", text: "a" },
				{ n: 2, kind: "machine", text: "b" },
				{ n: 3, kind: "machine", text: "c" },
			],
			verifyCommand: ["node", "x"],
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	assert.match(String(refused.content?.[0]?.text), /第一批步骤/, "activation refused for missing steps");

	const status = await loop.execute("id", { action: "get_status" }, undefined, undefined, { cwd: process.cwd() });
	const text = String(status.content?.[0]?.text);
	assert.match(text, /\[draft\]/, `goal must still be a draft, got: ${text}`);
	assert.match(text, /步骤：\s*\n\s*（无）/, "no steps attached");
});

test("real assembly: a development close without acceptance items is allowed", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");
	const ctx = { cwd: process.cwd(), hasUI: false };

	await loop.execute("id", { action: "create_goal", title: "开发", requirement: "r" }, undefined, undefined, ctx);
	await loop.execute(
		"id",
		{
			action: "activate_goal",
			criteria: [
				{ n: 1, kind: "machine", text: "a" },
				{ n: 2, kind: "machine", text: "b" },
				{ n: 3, kind: "machine", text: "c" },
			],
			verifyCommand: ["node", "x"],
			todos: ["干活"],
			branchMode: false,
		},
		undefined,
		undefined,
		ctx,
	);
	await loop.execute("id", { action: "start_todo", id: 1 }, undefined, undefined, ctx);
	await loop.execute("id", { action: "verify" }, undefined, undefined, ctx);
	await loop.execute(
		"id",
		{
			action: "complete_todo",
			id: 1,
			did: "改了状态存储的实现",
			evidence: "单元测试全部通过",
			unverified: "无",
			next: "跑完整验证和提交",
			drift: "还在目标上,没有跑偏",
		},
		undefined,
		undefined,
		ctx,
	);
	const closed = await loop.execute("id", { action: "close_goal" }, undefined, undefined, ctx);
	assert.match(String(closed.content?.[0]?.text), /完成/, "closed without a trial list");
});

test("real assembly: an acceptance goal needs its trial list", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");

	const refused = await loop.execute(
		"id",
		{
			action: "create_goal",
			kind: "acceptance",
			title: "验收",
			requirement: "用户逐条试用",
			understood: "用户逐条试用",
			notDoing: "不写代码",
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	assert.match(String(refused.content?.[0]?.text), /试做清单/, "refused without items");

	const created = await loop.execute(
		"id",
		{
			action: "create_goal",
			kind: "acceptance",
			title: "验收",
			requirement: "用户逐条试用",
			understood: "用户逐条试用",
			notDoing: "不写代码",
			todos: ["没目标时改文件 → 看到拒绝提示"],
		},
		undefined,
		undefined,
		{ cwd: process.cwd() },
	);
	assert.match(String(created.content?.[0]?.text), /验收目标 #\d+ 建好了/, "created with items");

	const status = await loop.execute("id", { action: "get_status" }, undefined, undefined, { cwd: process.cwd() });
	const text = String(status.content?.[0]?.text);
	assert.match(text, /验收目标/, "status shows the acceptance goal");
	assert.match(text, /没目标时改文件/, "status shows the item");
});

test("real assembly: standalone loop commands are registered", () => {
	const { commands } = boot();
	for (const name of ["loop", "loop-pass", "loop-fail", "loop-close", "loop-quick", "loop-drop", "loop-gap", "loop-explore"]) {
		assert.ok(commands.includes(name), `${name} exists`);
	}
	assert.ok(!commands.includes("loop-judge"), "judge is gone — pass and fail take its job");
});

test("real assembly: bare text criteria activate a goal", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");
	const ctx = { cwd: process.cwd(), hasUI: false };
	await loop.execute("id", { action: "create_goal", title: "t", requirement: "r" }, undefined, undefined, ctx);
	const activated = await loop.execute(
		"id",
		{
			action: "activate_goal",
			criteria: ["类型检查通过", "测试全过", "lint 干净"],
			verifyCommand: ["node", "x"],
			todos: ["干活"],
			branchMode: false,
		},
		undefined,
		undefined,
		ctx,
	);
	assert.match(String(activated.content?.[0]?.text), /目标已激活/);
	const status = await loop.execute("id", { action: "get_status" }, undefined, undefined, ctx);
	const text = String(status.content?.[0]?.text);
	assert.match(text, /1\. \[machine\] 类型检查通过/, `ordinal and kind filled in, got: ${text}`);
});

test("real assembly: F5 continues when idle", () => {
	const { shortcuts, sentMessages } = boot();
	const f5 = shortcuts.get("f5");
	assert.ok(f5, "f5 registered");
	f5.handler({ isIdle: () => true, ui: { notify: () => {} } });
	assert.deepEqual(
		sentMessages,
		[{ customType: "loop-continue", content: "继续", display: false }],
		"hidden message, not a user message",
	);
});

test("real assembly: F5 stays quiet while the model streams", () => {
	const { shortcuts, sentMessages } = boot();
	const f5 = shortcuts.get("f5");
	assert.ok(f5, "f5 registered");
	const notices: string[] = [];
	f5.handler({ isIdle: () => false, ui: { notify: (m: string) => notices.push(m) } });
	assert.deepEqual(sentMessages, [], "no message while streaming");
	assert.equal(notices.length, 1, "tells the user why");
});

test("real assembly: create_goal works without the optional restatement", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");
	const created = await loop.execute("id", { action: "create_goal", title: "t", requirement: "r" }, undefined, undefined, {
		cwd: process.cwd(),
	});
	assert.match(String(created.content?.[0]?.text), /目标草稿 #\d+ 建好了/, "optional fields are not required");
});

test("real assembly: verify counts as the running step's work", async () => {
	const { tools } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");
	const ctx = { cwd: process.cwd(), hasUI: false };
	await loop.execute(
		"id",
		{ action: "create_goal", title: "t", requirement: "r", understood: "u", notDoing: "n" },
		undefined,
		undefined,
		ctx,
	);
	const activated = await loop.execute(
		"id",
		{
			action: "activate_goal",
			criteria: [
				{ n: 1, kind: "machine", text: "a" },
				{ n: 2, kind: "machine", text: "b" },
				{ n: 3, kind: "machine", text: "c" },
			],
			verifyCommand: ["node", "x"],
			todos: ["干活"],
			branchMode: false,
		},
		undefined,
		undefined,
		ctx,
	);
	assert.match(String(activated.content?.[0]?.text), /目标已激活/);
	await loop.execute("id", { action: "start_todo", id: 1 }, undefined, undefined, ctx);
	await loop.execute("id", { action: "verify" }, undefined, undefined, ctx);
	const completed = await loop.execute("id", { action: "complete_todo", id: 1 }, undefined, undefined, ctx);
	assert.match(String(completed.content?.[0]?.text), /步骤 #1 完成/, "verify counted as the step's work");
	// Completion needs no report: the todo is the record.
	assert.ok(!String(completed.content?.[0]?.text).includes("did:"), "no report fields in the result");
});

test("real assembly: /loop-explore sends the topic as a user message", async () => {
	const { commandHandlers, userMessages } = boot();
	const handler = commandHandlers.get("loop-explore");
	assert.ok(handler, "loop-explore handler registered");
	const notices: string[] = [];
	await handler("我想开发暗色模式", { cwd: process.cwd(), hasUI: false, ui: { notify: (m: string) => notices.push(m) } });
	assert.deepEqual(userMessages, ["我想开发暗色模式"], "topic becomes a message — one command starts the discussion");
	assert.ok(notices.length > 0, "the user is told explore mode is on");
});

test("real assembly: explore mode refuses every action but get_status", async () => {
	const { tools, commandHandlers } = boot();
	const loop = tools.find((t) => t.name === "loop");
	assert.ok(loop, "loop tool registered");
	const ctx = { cwd: process.cwd(), hasUI: false, ui: { notify: () => {} } };
	const explore = commandHandlers.get("loop-explore");
	assert.ok(explore, "loop-explore handler registered");
	await explore("暗色模式", ctx);

	// Every mutating action is refused while the discussion is open — not
	// just create_goal. Looking is the one thing allowed.
	const mutating = [
		"create_goal",
		"activate_goal",
		"amend_criteria",
		"abandon_goal",
		"add_todos",
		"start_todo",
		"complete_todo",
		"void_todo",
		"set_verify_command",
		"verify",
		"review",
		"reconcile",
		"close_goal",
		"reset_acceptance",
	];
	for (const action of mutating) {
		const r = await loop.execute("id", { action }, undefined, undefined, ctx);
		assert.match(String(r.content?.[0]?.text), /还在探索模式/, `${action} must be refused`);
	}
	const status = await loop.execute("id", { action: "get_status" }, undefined, undefined, ctx);
	assert.doesNotMatch(String(status.content?.[0]?.text), /还在探索模式/, "get_status stays allowed");
});
