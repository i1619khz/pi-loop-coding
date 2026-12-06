import assert from "node:assert/strict";
import { test } from "node:test";
import { composeIntentPrefix, wrapRenderCall } from "./wrap.ts";
import { Text } from "@earendil-works/pi-tui";

function fakeTheme() {
	return { fg: (_color: string, s: string) => s, bold: (s: string) => s };
}

function renderToLines(component: { render(width: number): string[] }): string {
	return component.render(120).join("\n");
}

test("intent renders above original — first line is intent, original content preserved below", () => {
	const original = (args: Record<string, unknown>, theme: ReturnType<typeof fakeTheme>) => {
		return new Text(`read ${args.path}`, 0, 0);
	};
	const wrapped = wrapRenderCall("read", original);
	const out = renderToLines(wrapped({ i: "读认证模块:确认 token 刷新", path: "auth.ts" }, fakeTheme(), {}));
	const lines = out.split("\n");
	assert.ok(lines[0].includes("读认证模块:确认 token 刷新"), `first line must carry intent, got: ${lines[0]}`);
	assert.ok(lines[0].includes("read"), "tool name present");
	assert.ok(out.includes("auth.ts"), "original rendering content preserved below");
});

test("fallback renders intent when original renderer missing — never crashes", () => {
	const wrapped = wrapRenderCall("bash", undefined);
	const out = renderToLines(wrapped({ i: "跑测试", command: "npm test" }, fakeTheme(), {}));
	assert.ok(out.includes("跑测试"));
	assert.ok(out.includes("npm test"), "fallback shows the key argument");
});

test("intent field is stripped before delegating — original never sees i", () => {
	let seenKeys: string[] = [];
	const original = (args: Record<string, unknown>, theme: ReturnType<typeof fakeTheme>) => {
		seenKeys = Object.keys(args);
		return new Text("x", 0, 0);
	};
	const wrapped = wrapRenderCall("edit", original);
	wrapped({ i: "改配置", path: "a.ts" }, fakeTheme(), {});
	assert.ok(!seenKeys.includes("i"), `i must be stripped, got keys: ${seenKeys}`);
	assert.ok(seenKeys.includes("path"));
});
