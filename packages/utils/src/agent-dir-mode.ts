import * as fs from "node:fs";
import { $flag } from "./env";
import * as logger from "./logger";

/**
 * Set to `1` when several accounts of one group share the agent dir. omp then hardens the dir to setgid `2770` and
 * its databases to `0660` instead of owner-only `0700`/`0600`: the group keeps access, files created inside inherit
 * the group, and others stay out.
 */
export const AGENT_DIR_SHARED_GROUP_ENV = "OMP_AGENT_DIR_SHARED_GROUP";

/**
 * Whether the accounts of one group share this omp's dirs ({@link AGENT_DIR_SHARED_GROUP_ENV}). The shared daemon
 * then also opens its dir (setgid `2770`), token and database (`0660`/`0640`) and its sockets (`0660`, any peer of the
 * group, authenticated by the token) to the group.
 */
export function agentDirSharedGroup(): boolean {
	return $flag(AGENT_DIR_SHARED_GROUP_ENV);
}

/** Mode omp keeps on the agent dir: `0700`, or setgid `2770` under {@link AGENT_DIR_SHARED_GROUP_ENV}. */
export function agentDirMode(): number {
	return $flag(AGENT_DIR_SHARED_GROUP_ENV) ? 0o2770 : 0o700;
}

/** Mode omp keeps on the agent dir's databases: `0600`, or `0660` under {@link AGENT_DIR_SHARED_GROUP_ENV}. */
export function agentFileMode(): number {
	return $flag(AGENT_DIR_SHARED_GROUP_ENV) ? 0o660 : 0o600;
}

/**
 * Sets `target`'s mode to `mode` unless it already has those permission bits and every special bit (setgid…) `mode`
 * asks for. A missing target is left alone; a failed chmod (another account owns it) is logged, never thrown. No-op on
 * Windows, where POSIX modes mean nothing.
 */
export function hardenModeSync(target: string, mode: number): void {
	if (process.platform === "win32") return;
	let current: number;
	try {
		current = fs.statSync(target).mode & 0o7777;
	} catch {
		return;
	}
	const special = mode & 0o7000;
	if ((current & 0o777) === (mode & 0o777) && (current & special) === special) return;
	try {
		fs.chmodSync(target, mode);
	} catch (error) {
		logger.warn("Failed to harden permissions", { path: target, mode: mode.toString(8), error: String(error) });
	}
}
