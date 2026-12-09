/**
 * config.ts — project config from .pi/loop.json. Optional by design: a
 * missing file means the defaults, and every field is additive. The point
 * is that a project's own tools (formatter, linter) plug in without the
 * plugin knowing their names.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LoopConfig {
	/**
	 * Commands run in order before a commit lands. A formatter rewrites
	 * files (deterministic, not for review); a linter only reports, and a
	 * non-zero exit stops the commit here.
	 */
	beforeCommit: string[];
}

const DEFAULTS: LoopConfig = { beforeCommit: [] };

export function readLoopConfig(cwd: string): LoopConfig {
	const path = join(cwd, ".pi", "loop.json");
	try {
		if (!existsSync(path)) return DEFAULTS;
		const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<LoopConfig>;
		return {
			beforeCommit: Array.isArray(raw.beforeCommit) ? raw.beforeCommit.filter((c) => typeof c === "string" && c.trim()) : [],
		};
	} catch {
		// A broken config must not break commits — the defaults apply.
		return DEFAULTS;
	}
}
