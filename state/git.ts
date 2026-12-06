/**
 * pi-loop-coding — git integration for branch mode (ORIGINAL policy).
 *
 * HARD BOUNDARY: this module reads git state and creates branches. It never
 * commits, never pushes, never merges, never touches the user's history.
 * Those decisions belong to the user — the plugin checks and reminds,
 * nothing more.
 *
 * All operations go through a minimal exec injection so tests can drive them
 * against real temporary repositories.
 */

export interface GitExec {
	(cmd: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface GitStatus {
	/** Current branch name, or null if detached/not a repo. */
	branch: string | null;
	/** True when there are uncommitted changes (staged or unstaged, incl. untracked). */
	dirty: boolean;
	/** Full HEAD commit hash, or null if no commits yet. */
	head: string | null;
	/** True when cwd is inside a git worktree at all. */
	isRepo: boolean;
}

async function run(exec: GitExec, cwd: string, args: string[]): Promise<string | null> {
	const r = await exec("git", args, cwd);
	if (r.code !== 0) return null;
	return r.stdout.trim();
}

export async function gitStatus(exec: GitExec, cwd: string): Promise<GitStatus> {
	const inside = await run(exec, cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside !== "true") return { branch: null, dirty: false, head: null, isRepo: false };
	const branch = await run(exec, cwd, ["branch", "--show-current"]);
	const head = await run(exec, cwd, ["rev-parse", "HEAD"]);
	const status = await run(exec, cwd, ["status", "--porcelain"]);
	return {
		branch: branch || null,
		dirty: (status ?? "").length > 0,
		head,
		isRepo: true,
	};
}

/**
 * Create and switch to a new branch. Returns null on success, or the reason
 * it refused/failed. Refuses to overwrite an existing branch.
 */
export async function createBranch(exec: GitExec, cwd: string, name: string): Promise<string | null> {
	const existing = await run(exec, cwd, ["branch", "--list", name]);
	if (existing) return `分支 ${name} 已经存在——要么换个目标标题,要么先处理掉旧分支。`;
	const r = await exec("git", ["checkout", "-b", name], cwd);
	if (r.code !== 0) return `创建分支失败:${r.stderr.trim().slice(0, 200)}`;
	return null;
}

/** Branch name for a goal: loop/<id>-<slug>, filesystem- and git-safe. */
export function goalBranchName(goalId: number, title: string): string {
	const slug = title
		.toLowerCase()
		.replace(/[^\p{Letter}\p{Number}]+/gu, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `loop/${goalId}-${slug || "goal"}`;
}

/**
 * The merge-base ref for PR-style review: where this branch diverged from
 * base. Falls back to base itself when no merge-base exists.
 */
export async function mergeBase(exec: GitExec, cwd: string, base: string): Promise<string | null> {
	const mb = await run(exec, cwd, ["merge-base", base, "HEAD"]);
	return mb ?? (await run(exec, cwd, ["rev-parse", base]));
}
