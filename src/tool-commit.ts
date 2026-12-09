/**
 * tool-commit.ts — the commit tool, structured. The fixed parts of the
 * message (type vocabulary, parentheses, dash bullets) are chosen or
 * generated, never model-written; only the free words (scope, subject,
 * bullet texts) come from the caller, and they get validated. The tool
 * result previews the exact committed message so a malformed commit never
 * lands silently. Message passes to git argv directly, no shell.
 */

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import type { Runtime } from "./runtime.ts";
import { readLoopConfig } from "./config.ts";
import { COMMIT_TYPES, composeCommitMessage, createCommit, scopeCandidates } from "./state/git.ts";
import { decideWriteGate } from "./state/store.ts";

/** Real files and directories at the project root — the scope vocabulary. */
function realScopeCandidates(cwd: string): string[] {
	try {
		const entries = readdirSync(cwd);
		const names: string[] = [];
		for (const e of entries) {
			names.push(e);
			// one level of directories joins the vocabulary too (src/state → state)
			try {
				if (!e.startsWith(".") && statSync(join(cwd, e)).isDirectory() && e !== "node_modules") {
					for (const sub of readdirSync(join(cwd, e))) names.push(sub);
				}
			} catch {
				/* unreadable dir — skip */
			}
		}
		return scopeCandidates(names);
	} catch {
		return [];
	}
}

export function registerCommitTool(rt: Runtime) {
	rt.pi.registerTool({
		name: "commit",
		label: "Commit",
		description: `Commit code to git with a STRUCTURED message — you supply the parts, the tool assembles the format.
- type: pick one of ${COMMIT_TYPES.join("/")};
- scope: one lowercase word naming where the change struck — a real file or directory of this project (extension dropped: README.md → readme);
- subject: one continuous sentence, verb first (添加xx / 修复xx / 改用xx), ≤50 chars, no uppercase opening, no spaces at Chinese-English boundaries;
- bullets: 1+ body lines, one point each, WITHOUT the leading dash (the tool adds "- ");
- files: optional, omit to commit everything (git add -A).
The result previews the exact message that was committed. Never auto-commits; only fire when the work is actually done.`,
		parameters: Type.Object({
			type: Type.String({ description: `one of: ${COMMIT_TYPES.join(", ")}` }),
			scope: Type.String({ description: "one lowercase word — a real file/dir of the project, extension dropped" }),
			subject: Type.String({ description: "one continuous sentence, verb first, ≤50 chars" }),
			bullets: Type.Array(Type.String(), { description: "body points, one per line, no leading dash" }),
			files: Type.Optional(Type.Array(Type.String(), { description: "file paths to commit; omit to commit all changes" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: `❌ ${error}` }], details: {}, isError: true });
			// A commit IS a write — same gate as edit/write, same exemption.
			const gateRefusal = decideWriteGate(rt.state, rt.quickMode);
			if (gateRefusal) return fail(gateRefusal);
			const composed = composeCommitMessage({
				type: params.type,
				scope: params.scope,
				subject: params.subject,
				bullets: params.bullets,
			});
			if (!composed.ok) return fail(composed.error);
			// Scope reality check: it must name a real file or directory of this
			// project. Not a taxonomy police — a typo catcher. The candidates
			// list comes with the refusal so the fix is one read away.
			const candidates = realScopeCandidates(ctx.cwd);
			if (candidates.length > 0 && !candidates.includes(params.scope)) {
				return fail(
					`scope "${params.scope}" doesn't match any real file or directory here — pick one of: ${candidates.join(", ")}`,
				);
			}
			// Config hooks: the project's own formatter and linter run before the
			// commit lands. A formatter rewrites files (its output is deterministic,
			// not for review) and the rewrites ride along in this commit; a linter
			// only reports, and a non-zero exit stops here.
			const config = readLoopConfig(ctx.cwd);
			const hookNotes: string[] = [];
			for (const command of config.beforeCommit) {
				const [cmd, ...args] = command.split(" ").filter(Boolean);
				if (!cmd) continue;
				// Windows: npm/npx/yarn/pnpm are .cmd wrappers that plain spawn
				// cannot execute — run those through cmd.exe, like verify does.
				const needsShell = process.platform === "win32" && /^(npm|npx|yarn|pnpm|bun)$/i.test(cmd);
				const [realCmd, realArgs] = needsShell ? ["cmd.exe", ["/c", cmd, ...args]] : [cmd, args];
				const result = await rt.pi.exec(realCmd, realArgs, { cwd: ctx.cwd, timeout: 120_000 });
				if (result.code !== 0) {
					const tail = `${result.stdout}\n${result.stderr}`.trim().slice(-800);
					return fail(`提交前命令失败:${command}(退出码 ${result.code})\n${tail}`);
				}
				hookNotes.push(command);
			}
			const r = await createCommit(rt.gitExec, ctx.cwd, composed.message, params.files);
			if (!r.ok) return fail(r.error ?? "commit failed");
			// Preview: the exact bytes git received, so nothing about the
			// assembly is trust-me. This IS the commit, verbatim.
			const hookLine = hookNotes.length ? `\n提交前跑了:${hookNotes.join(" · ")}` : "";
			return {
				content: [
					{
						type: "text" as const,
						text: `✅ committed ${r.hash} —— ${r.statLine}${hookLine}\nbranch: ${r.branch ?? "detached"}\n\ncommitted message, verbatim:\n${composed.message}`,
					},
				],
				details: { hash: r.hash, message: composed.message },
			};
		},
	});
}
