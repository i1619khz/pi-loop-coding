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
	if (existing) return `branch ${name} already exists — change the goal title or deal with the old branch first.`;
	const r = await exec("git", ["checkout", "-b", name], cwd);
	if (r.code !== 0) return `branch creation failed: ${r.stderr.trim().slice(0, 200)}`;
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

export interface CommitResult {
	ok: boolean;
	error?: string;
	hash?: string;
	statLine?: string;
	branch?: string | null;
}

/** Commit types — the vue word list, fixed so the log stays machine-readable. */
export const COMMIT_TYPES = [
	"feat",
	"fix",
	"docs",
	"dx",
	"style",
	"refactor",
	"perf",
	"test",
	"workflow",
	"build",
	"ci",
	"chore",
	"types",
	"wip",
	"release",
] as const;

/**
 * Validate a commit message against vue's strict conventional-commits rules
 * (https://github.com/vuejs/core/blob/main/scripts/verify-commit.js):
 * type(scope)?: subject, type from the fixed list, subject ≤ 50 chars, and
 * no uppercase anywhere in the header — vue's regex is all-lowercase, so a
 * capital anywhere fails it. Chinese subjects have no case, so the rule
 * only bites when the subject starts with a latin capital (e.g. a pasted
 * identifier). Staged checks instead of one regex so the refusal can say
 * exactly which rule broke. Pure and exported for tests.
 */
export function validateCommitMessage(message: string): { ok: true } | { ok: false; error: string } {
	const lines = message.trim().split("\n");
	const firstLine = lines[0];
	const m = firstLine.match(/^(?:revert: )?([a-z]+)(\(.+\))?: (.*)$/);
	if (!m) {
		return {
			ok: false,
			error:
				`bad commit format — need "type(scope): subject", e.g. "fix(gates): gate window misses custom role". ` +
				`types: ${COMMIT_TYPES.join(", ")}`,
		};
	}
	const [, type, scope, subject] = m;
	// Scope is MANDATORY here, stricter than vue's optional scope — user
	// ruling, no exceptions: a header that can't say where it struck is a
	// header that makes you open the diff to find out.
	if (!scope)
		return {
			ok: false,
			error: `missing scope — write "type(scope): subject", e.g. "feat(loop): ..." — scope names where the change struck`,
		};
	if (/[A-Z]/.test(scope))
		return { ok: false, error: "scope must be lowercase — filenames lose their extension and case (README.md → readme)" };
	if (/[\s]/.test(scope)) return { ok: false, error: "scope must be one word — no spaces inside the parentheses" };
	if (!(COMMIT_TYPES as readonly string[]).includes(type)) {
		return {
			ok: false,
			error: `unknown type "${type}" — pick one of: ${COMMIT_TYPES.join(", ")}`,
		};
	}
	if (!subject) return { ok: false, error: "empty subject — say what the commit does, the type alone isn't the message" };
	if (subject.length > 50)
		return { ok: false, error: `subject is ${subject.length} chars, cap is 50 — the detail goes in the body, not the header` };
	// vue's no-uppercase rule targets Title-Case subjects. Adapted: only the
	// TYPE and the subject's first letter are policed — proper nouns mid-
	// subject (README, TypeScript) are legitimate and stay. The intent — no
	// title-case-opened subjects — is preserved.
	if (/[A-Z]/.test(type)) return { ok: false, error: `type "${type}" must be lowercase` };
	if (/^[A-Z]/.test(subject))
		return {
			ok: false,
			error: "subject must not start with a capital letter (vue's no-title-case rule) — proper nouns mid-subject like README are fine",
		};
	// Body discipline, user ruling: every content line after the blank
	// separator must be a dash bullet — "- 描述". Free paragraphs read as
	// wall-of-text in the log; bullets force one point per line. Multi-line
	// subjects are already impossible (subject is the first line only).
	const rest = lines.slice(1).join("\n").trim();
	if (rest) {
		if (lines.length > 1 && lines[1] !== "") return { ok: false, error: "the body must start after one blank line under the header" };
		const bodyLines = lines.slice(2).filter((l) => l.trim());
		if (bodyLines.length === 0) return { ok: false, error: "a body that is only a blank line is no body — write bullets or drop it" };
		const nonBullet = bodyLines.find((l) => !l.startsWith("- "));
		if (nonBullet)
			return {
				ok: false,
				error: `body lines must all be dash bullets starting with "- " — this line isn't: "${nonBullet.slice(0, 40)}"`,
			};
	}
	return { ok: true };
}

/**
 * Assemble a commit message from structured parts — the fixed parts (type,
 * parens, dash bullets) are generated, never model-written, so format drift
 * is structurally impossible. Only the free words (scope, subject, bullets)
 * need validation, and they get it here. Pure and exported for tests.
 */
export function composeCommitMessage(parts: {
	type: string;
	scope: string;
	subject: string;
	bullets: string[];
}): { ok: true; message: string } | { ok: false; error: string } {
	if (!(COMMIT_TYPES as readonly string[]).includes(parts.type)) {
		return { ok: false, error: `unknown type "${parts.type}" — pick one of: ${COMMIT_TYPES.join(", ")}` };
	}
	const scope = parts.scope.trim();
	if (!scope) return { ok: false, error: "scope is required — name the file or area the change struck, one lowercase word" };
	if (/[A-Z]/.test(scope))
		return { ok: false, error: "scope must be lowercase — filenames lose their extension and case (README.md → readme)" };
	if (/\s/.test(scope)) return { ok: false, error: "scope must be one word, no spaces" };
	const subject = parts.subject.trim();
	if (!parts.bullets.length || parts.bullets.some((b) => !b.trim())) {
		return { ok: false, error: "at least one body bullet is required — one point per line, no empty bullets" };
	}
	if (parts.bullets.some((b) => b.trim().startsWith("-"))) {
		return { ok: false, error: 'bullets must NOT start with "-" — the dash is added by the tool; write only the text after it' };
	}
	const message = `${parts.type}(${scope}): ${subject}\n\n${parts.bullets.map((b) => `- ${b.trim()}`).join("\n")}`;
	// The assembled message goes through the same validator as everything
	// else — subject length, capital-opening, all of it. One judge for all.
	const check = validateCommitMessage(message);
	if (!check.ok) return check;
	return { ok: true, message };
}

/**
 * Does this scope name something real in the project? Directory basenames
 * one level deep plus root-level filenames without their extension. Loose
 * on purpose — the point is catching typos and invented words, not policing
 * a taxonomy. Reads the directory itself, no git needed.
 */
export function scopeCandidates(dirEntries: string[]): string[] {
	return (
		dirEntries
			// only .git is off-limits — dotfile configs (.oxlintrc, .githooks) are
			// real scope targets; filtering them out was the vocabulary lying
			// about the project. node_modules is never a scope.
			.filter((e) => e !== ".git" && e !== "node_modules")
			.map((e) =>
				e
					.replace(/^\.+/, "")
					.replace(/\.[^.]+$/, "")
					.toLowerCase(),
			)
			.filter((e) => e)
	);
}

/**
 * Create a commit. The message travels as a raw argv element to git —
 * no shell, no tempfile, no escaping because the string is never re-parsed.
 * Never invoked automatically; the caller owns the decision and the message.
 */
export async function createCommit(exec: GitExec, cwd: string, message: string, files?: string[]): Promise<CommitResult> {
	const msg = message.trim();
	if (!msg) return { ok: false, error: "empty commit message — a commit without a message is a ledger entry with nothing written in it" };
	const format = validateCommitMessage(msg);
	if (!format.ok) return { ok: false, error: format.error };
	const st = await gitStatus(exec, cwd);
	if (!st.isRepo) return { ok: false, error: "not inside a git repository." };

	const addArgs = files?.length ? ["add", "--", ...files] : ["add", "-A"];
	const add = await exec("git", addArgs, cwd);
	if (add.code !== 0) return { ok: false, error: `git add failed: ${add.stderr.trim().slice(0, 200)}` };

	const diffCached = await exec("git", ["diff", "--cached", "--quiet"], cwd);
	if (diffCached.code === 0) return { ok: false, error: "nothing to commit — the tree is clean, or the named files have no changes" };

	const commit = await exec("git", ["commit", "-m", msg], cwd);
	if (commit.code !== 0) return { ok: false, error: `git commit failed: ${commit.stderr.trim().slice(0, 300)}` };

	const head = await exec("git", ["rev-parse", "--short", "HEAD"], cwd);
	const stat = await exec("git", ["diff", "--stat", "HEAD~1", "HEAD"], cwd);
	return {
		ok: true,
		hash: head.stdout.trim(),
		statLine: stat.stdout.trim().split("\n").pop() ?? "",
		branch: st.branch,
	};
}
