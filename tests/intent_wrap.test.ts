import assert from "node:assert/strict";
import { test } from "node:test";
import { composeIntentPrefix, wrapRenderCall } from "../src/intent/wrap.ts";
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
	const { intentRendererResolver } = await import("../src/intent/wrap.ts");
	const base = { renderCall: "base-call", renderResult: "base-result" };
	const out = intentRendererResolver("grep", () => base as never);
	assert.equal(out, base, "non-intent tools get exactly what the chain gave");
});

test("renderer resolver wraps both renderers — renderCall stacks intent, renderResult passes behavior", async () => {
	const { intentRendererResolver } = await import("../src/intent/wrap.ts");
	const baseCall = () => null;
	const baseResult = () => null;
	const out = intentRendererResolver("read", () => ({ renderCall: baseCall, renderResult: baseResult }) as never)!;
	assert.notEqual(out!.renderResult, baseResult, "renderResult is wrapped — lastComponent firewall");
	assert.notEqual(out!.renderCall, baseCall, "renderCall is the intent-stacking wrapper");
});

test("renderer resolver survives empty chain — intent still renders", async () => {
	const { intentRendererResolver } = await import("../src/intent/wrap.ts");
	const out = intentRendererResolver("bash", () => undefined)!;
	assert.ok(out?.renderCall, "no downstream still yields a renderer");
	const rendered = (out!.renderCall as Function)({ i: "跑测试", command: "npm test" }, fakeTheme(), {});
	assert.ok(renderToLines(rendered).includes("跑测试"));
});

test("repaint cycle survives — downstream never sees our VStack as lastComponent", async () => {
	const { intentRendererResolver } = await import("../src/intent/wrap.ts");
	// Faithful imitation of the built-in bash renderer: reuses lastComponent via setText.
	const builtInLike = {
		renderCall: (args: Record<string, unknown>, theme: ReturnType<typeof fakeTheme>, context: { lastComponent?: any }) => {
			const text = context.lastComponent ?? new Text("", 0, 0);
			text.setText(`$ ${args.command ?? ""}`);
			return text;
		},
		renderResult: (_r: unknown, _o: unknown, _t: ReturnType<typeof fakeTheme>, context: { lastComponent?: any }) => {
			const c = context.lastComponent ?? new Text("", 0, 0);
			return c;
		},
	};
	const out = intentRendererResolver("bash", () => builtInLike as never)!;
	const renderCall = out!.renderCall as (a: Record<string, unknown>, t: ReturnType<typeof fakeTheme>, c: { lastComponent?: unknown }) => { render(w: number): string[] };

	// pi's repaint loop: second pass hands back OUR previous component.
	const first = renderCall({ i: "跑验证", command: "npm test" }, fakeTheme(), {});
	const second = renderCall({ i: "跑验证", command: "npm test --verbose" }, fakeTheme(), { lastComponent: first });
	const third = renderCall({ i: "跑验证", command: "npm test --verbose 2>&1" }, fakeTheme(), { lastComponent: second });

	const rendered = renderToLines(third);
	assert.ok(rendered.includes("跑验证"), "intent line survives repeated repaints");
	assert.ok(rendered.includes("npm test --verbose"), "latest command text present");
});

test("renderResult behavior preserved — content passes through, lastComponent firewalled", async () => {
	const { intentRendererResolver } = await import("../src/intent/wrap.ts");
	let sawLastComponent: unknown = "sentinel";
	const baseResult = (_r: unknown, _o: unknown, _t: unknown, context: { lastComponent?: unknown }) => {
		sawLastComponent = context.lastComponent;
		return "rendered-result";
	};
	const out = intentRendererResolver("read", () => ({ renderResult: baseResult }) as never)!;
	const wrapped = out!.renderResult as Function;
	const ret = wrapped({ content: [] }, {}, fakeTheme(), { lastComponent: { fake: true } });
	assert.equal(ret, "rendered-result", "downstream result returned unchanged");
	assert.equal(sawLastComponent, undefined, "downstream never sees foreign lastComponent");
});
