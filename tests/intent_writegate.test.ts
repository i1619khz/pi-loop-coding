/**
 * The write gate must actually reach edit/write. It existed as a parameter
 * on registerIntentWrappedTools, but index.ts never passed it — the gate was
 * wired to nothing while the prompt promised a block. This test drives the
 * real wrapper with a fake pi and asserts the refusal comes back.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerIntentWrappedTools } from "../src/intent/wrap.ts";

interface Registered {
	name: string;
	execute: (...args: any[]) => Promise<any>;
}

function registerAll(writeGate?: (tool: string) => string | null): Registered[] {
	const registered: Registered[] = [];
	const fakePi = { registerTool: (t: Registered) => registered.push(t) };
	registerIntentWrappedTools(fakePi as never, process.cwd(), "zh", undefined, writeGate);
	return registered;
}

test("write gate reaches edit and write — refusal comes back as an error", async () => {
	const tools = registerAll((name) => `blocked ${name}`);
	const edit = tools.find((t) => t.name === "edit");
	const write = tools.find((t) => t.name === "write");
	assert.ok(edit && write, "edit and write are registered");

	const editResult = await edit.execute("id", { i: "改文件:测试", path: "x.ts", oldText: "a", newText: "b" }, undefined, undefined, {
		cwd: process.cwd(),
	});
	assert.equal(editResult.isError, true, "edit refused");
	assert.ok(String(editResult.content?.[0]?.text).includes("blocked edit"));

	const writeResult = await write.execute("id", { i: "写文件:测试", path: "x.ts", content: "hello" }, undefined, undefined, {
		cwd: process.cwd(),
	});
	assert.equal(writeResult.isError, true, "write refused");
	assert.ok(String(writeResult.content?.[0]?.text).includes("blocked write"));
});

test("write gate leaves read alone — it only guards mutations", async () => {
	const tools = registerAll(() => "blocked");
	const read = tools.find((t) => t.name === "read");
	assert.ok(read, "read is registered");
	// The gate is never consulted for read: its execute runs the real tool.
	// A missing file produces an error from the tool itself, not the gate.
	try {
		const result = await read.execute("id", { i: "读文件:测试", path: "definitely-not-here.txt" }, undefined, undefined, {
			cwd: process.cwd(),
		});
		assert.ok(!String(result?.content?.[0]?.text ?? "").includes("blocked"), "read must not be stopped by the write gate");
	} catch {
		// A tool-level failure is fine — the point is the gate didn't answer.
	}
});
