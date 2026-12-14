import { isRecord } from "@oh-my-pi/pi-utils";
import type { AsyncJobDetails } from "./job-manager";

/**
 * Progress record of one task job's agent. A batch `task` call shares one
 * `progress` array across its jobs, so the entry whose `id` is `agentId` wins;
 * a job reporting only its own spawn falls back to the first entry. Used by job
 * snapshots, elapsed `wait` rows and eval `wait()` progress rows.
 */
export function agentProgress(
	details: AsyncJobDetails | undefined,
	agentId: string,
): Record<string, unknown> | undefined {
	const progress = details?.progress;
	if (!Array.isArray(progress)) return undefined;
	let first: Record<string, unknown> | undefined;
	for (const record of progress) {
		if (!isRecord(record)) continue;
		if (record.id === agentId) return record;
		first ??= record;
	}
	return first;
}
