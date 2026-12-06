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
	const downstream = (args: Record<string, unknown>, theme: ReturnType<typeof fakeTheme>) => {
		return new Text(`read ${args.path}`, 0, 0);
	};
	const wrapped = wrapRenderCall("read", downstream);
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

test("renderer resolver passes non-intent tools through untouched", async () => {
	const { intentRendererResolver } = await import("./wrap.ts");
	const base = { renderCall: "base-call", renderResult: "base-result" };
	const out = intentRendererResolver("grep", () => base as never);
	assert.equal(out, base, "non-intent tools get exactly what the chain gave");
});

test("renderer resolver keeps built-in renderResult and wraps renderCall for intent tools", async () => {
	const { intentRendererResolver } = await import("./wrap.ts");
	const baseCall = () => null;
	const baseResult = () => null;
	const out = intentRendererResolver("read", () => ({ renderCall: baseCall, renderResult: baseResult }) as never)!;
	assert.equal(out!.renderResult, baseResult, "renderResult passes through by identity");
	assert.notEqual(out!.renderCall, baseCall, "renderCall is the intent-stacking wrapper");
});

test("renderer resolver survives empty chain — intent still renders", async () => {
	const { intentRendererResolver } = await import("./wrap.ts");
	const out = intentRendererResolver("bash", () => undefined)!;
	assert.ok(out?.renderCall, "no downstream still yields a renderer");
	const rendered = (out!.renderCall as Function)({ i: "跑测试", command: "npm test" }, fakeTheme(), {});
	assert.ok(renderToLines(rendered).includes("跑测试"));
});
