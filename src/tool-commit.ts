/**
 * tool-commit.ts — the commit tool. Message passes to git argv directly,
 * no shell, no temp file — escaping bugs are structurally impossible.
 * Never auto-fires; the message is always caller-written.
 */

import { Type } from "typebox";
import type { Runtime } from "./runtime.ts";
import { createCommit } from "./state/git.ts";

export function registerCommitTool(rt: Runtime) {
	rt.pi.registerTool({
		name: "commit",
		label: "Commit",
		description: `Commit code to git. The message goes to git argv directly, no shell — multiline, quotes, hash signs, Chinese, nothing breaks.
- message is required: it IS the commit message, don't build it with scripts;
- files is optional: which files to commit; omit it to commit all current changes (git add -A first);
- on success returns the commit hash and change stats.
Discipline: this tool only acts when explicitly called, never auto-commits; the caller writes the message.`,
		parameters: Type.Object({
			message: Type.String({ description: "the commit message, passed as-is to git — may contain multiline/quotes/hash/Chinese" }),
			files: Type.Optional(Type.Array(Type.String(), { description: "file paths to commit; omit to commit all changes" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const fail = (error: string) => ({ content: [{ type: "text" as const, text: `❌ ${error}` }], details: {}, isError: true });
			const r = await createCommit(rt.gitExec, ctx.cwd, params.message ?? "", params.files);
			if (!r.ok) return fail(r.error ?? "commit failed");
			return {
				content: [{ type: "text" as const, text: `✅ committed ${r.hash} —— ${r.statLine}\nbranch: ${r.branch ?? "detached"}` }],
				details: { hash: r.hash },
			};
		},
	});
}
