/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including revivals registered before
 * a second crash; older interrupted work is not restarted.
 * Every persisted subagent transcript under the session ({@link collectSubSessions})
 * that its process left mid-turn ({@link hasRestorableTurn}), was not killed (no
 * tombstone) and can be revived (a `session_init` contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again. A parent whose own
 * restored turn was cut off in the `task` call that spawned such subagents does not
 * replay that call ({@link ContinuingSubagents}): it would spawn them a second time.
 *
 * A subagent cut off mid-turn that cannot be revived (isolated, no `session_init`,
 * a registry entry that does not match its transcript, or a revival that fails) is
 * not dropped: its parent receives a failed `async-result` for the job id it knew,
 * carrying the subagent's recorded yields, latest assistant text and request count.
 *
 * Every resume of a session runs this subagent recovery ({@link recoverSubagents}):
 * an RPC host's `--resume` and an interactive `--resume`/`--continue` too, since the
 * activation they record moves the boundary past the cut-off subagents for good.
 * `--restore` also goes on with the session's own interrupted turn.
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import { errorMessage, logger, prompt } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import type { PersistedSessionInit, SessionEntry } from "../session/session-entries";
import { extractSessionInit } from "../session/session-manager";
import { customSessionStorage } from "../session/session-storage";
import { collectSubSessions, type SubSession } from "../session/sub-sessions";
import lostInRestartTemplate from "../prompts/tools/task-lost-in-restart.md" with { type: "text" };
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";
import type { SingleResult } from "./task-details";
import { lastAssistantText, yieldSections } from "./transcript-progress";
import { buildWorkPoolOutputSchema } from "./workpool-yield";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(entries: readonly SessionEntry[]): { start: number; reactivated: Set<string> } | undefined {
	let current = false;
	const reactivated = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) {
			if (!current) {
				current = true;
				continue;
			}
			const start = Date.parse(entry.timestamp);
			return Number.isFinite(start) ? { start, reactivated } : undefined;
		}
		if (current && entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE && typeof entry.data === "string") {
			reactivated.add(entry.data);
		}
	}
	return undefined;
}

function lastMessageTime(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const timestamp = Date.parse(entry.timestamp);
		return Number.isFinite(timestamp) ? timestamp : undefined;
	}
	return undefined;
}

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** What resuming a session did with the subagents its last process left mid-turn. */
export interface SubagentRecovery {
	/** Ids of the subagents that go on with their turns, parents before their children. */
	subagents: string[];
	/** Ids of the subagents that cannot go on, reported to their parents as failed `task` jobs. */
	lost: string[];
}

/** What `omp --restore` went on with. */
export interface RestoreOutcome extends SubagentRecovery {
	/** The session's own interrupted turn goes on. */
	turn: boolean;
}

/**
 * Has `session` go on with what its last process left unfinished: its subagents'
 * interrupted turns, each as a background job of its parent (registered first, so
 * a resumed turn waiting on such a job finds it), then its own interrupted turn.
 */
export async function restoreSession(session: AgentSession, options: RestoreOptions = {}): Promise<RestoreOutcome> {
	const { revivals, lost } = await recoverInterrupted(session, options);
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents: revivals.map(revival => revival.id), lost };
}

/**
 * Recover the subagents `session`'s last process left mid-turn, without touching the
 * session's own turn: each revivable one goes on as a background job of its parent,
 * each other one is reported to its parent as a failed `task` job.
 */
export async function recoverSubagents(session: AgentSession, options: RestoreOptions = {}): Promise<SubagentRecovery> {
	const { revivals, lost } = await recoverInterrupted(session, options);
	return { subagents: revivals.map(revival => revival.id), lost };
}

async function recoverInterrupted(
	session: AgentSession,
	options: RestoreOptions,
): Promise<{ revivals: Revival[]; lost: string[] }> {
	const manager = session.asyncJobManager;
	if (!manager) return { revivals: [], lost: [] };
	const { revivals, lost } = await findInterrupted(session);
	for (const revival of revivals) await startRevival(session, manager, revival, revivals, options);
	for (const subagent of lost) {
		manager.publishFailed("task", subagent.id, lostReport(subagent), {
			id: subagent.id,
			agentId: subagent.id,
			ownerId: subagent.ownerId,
		});
	}
	if (revivals.length > 0) logger.info("Restored interrupted subagents", { ids: revivals.map(r => r.id) });
	if (lost.length > 0) logger.warn("Interrupted subagents cannot be revived; reported as failed", { lost });
	return { revivals, lost: lost.map(subagent => subagent.id) };
}

/** A subagent its last process left mid-turn that cannot go on, and why. */
interface LostSubagent {
	id: string;
	/** The agent its result goes to. */
	ownerId: string;
	agentName: string;
	task: string;
	entries: readonly SessionEntry[];
	reason: string;
}

/**
 * The failed `<task-result>` a parent receives for `subagent`: the reason, its request
 * count, and what its transcript shows it produced (accepted yields, latest text).
 */
function lostReport(subagent: LostSubagent): string {
	const { id, entries, reason } = subagent;
	const messages = entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	const sections = yieldSections(messages);
	const lastText = lastAssistantText(messages);
	const requests = messages.filter(message => message.role === "assistant").length;
	const first = entries.find(entry => entry.type === "message");
	const start = first ? Date.parse(first.timestamp) : Number.NaN;
	const end = lastMessageTime(entries);
	const durationMs = Number.isFinite(start) && end !== undefined ? Math.max(0, end - start) : 0;
	const output = prompt.render(lostInRestartTemplate, {
		id,
		reason,
		requests,
		sections,
		lastText,
		empty: sections.length === 0 && !lastText,
	});
	return formatTaskResultSummary(
		{
			index: 0,
			id,
			agent: subagent.agentName,
			agentSource: "user",
			task: subagent.task,
			exitCode: 1,
			output,
			stderr: "",
			truncated: false,
			durationMs,
			tokens: 0,
			requests,
			error: `lost when its parent's process ended: ${reason}`,
		},
		{ totalDurationMs: durationMs },
	);
}

/** A subagent its last process left mid-turn that can go on. */
interface Revival {
	id: string;
	ref: AgentRef;
	sessionFile: string;
	init: PersistedSessionInit;
	entries: readonly SessionEntry[];
}

/** The revivals `ownerId` spawned, keyed by its spawning call. */
function continuingOf(ownerId: string, revivals: readonly Revival[]): ContinuingSubagents {
	const calls: Record<string, string[]> = {};
	for (const { id, ref, init } of revivals) {
		if ((ref.parentId ?? MAIN_AGENT_ID) !== ownerId || !init.parentToolCallId) continue;
		(calls[init.parentToolCallId] ??= []).push(id);
	}
	return calls;
}

/** The agent `sub` reports to: its registry parent, else the transcript it nests under. */
function ownerOf(sub: SubSession, ref: AgentRef | undefined, subSessions: Record<string, SubSession>): string {
	if (ref?.parentId) return ref.parentId;
	return sub.parent === null ? MAIN_AGENT_ID : (subSessions[sub.parent]?.agentId ?? MAIN_AGENT_ID);
}

/**
 * Every subagent of `session` that its last process left mid-turn (see the module
 * docs), parents before their children: those that can go on, and those that cannot.
 * None for a session without a file.
 */
async function findInterrupted(session: AgentSession): Promise<{ revivals: Revival[]; lost: LostSubagent[] }> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return { revivals: [], lost: [] };
	const previous = previousActivation(session.sessionManager.getEntries());
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return { revivals: [], lost: [] };
	}
	const registry = AgentRegistry.global();
	const storage = customSessionStorage(session.sessionManager.getStorage?.());
	await ensurePersistedRoster(registry, sessionFile, storage);
	const subSessions = await collectSubSessions(sessionFile, {
		storage,
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const revivals: Revival[] = [];
	const lost: LostSubagent[] = [];
	for (const key of keys) {
		const sub = subSessions[key]!;
		if (sub.aborted || !hasRestorableTurn(sub.entries)) continue;
		const lastMessage = lastMessageTime(sub.entries);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(sub.agentId))) {
			continue;
		}
		const id = sub.agentId;
		const ref = registry.get(id);
		const init = extractSessionInit(sub.entries);
		const expectedFile = path.resolve(sessionFile.slice(0, -6), `${key}.jsonl`);
		const reason = !init
			? "its transcript has no spawn record to rebuild it from"
			: init.isolated
				? "it ran in an isolated worktree, which does not outlive its process"
				: !ref?.sessionFile ||
					  ref.kind !== "sub" ||
					  agentTranscriptStorage(ref) !== storage ||
					  path.resolve(ref.sessionFile) !== expectedFile
					? "its registry entry does not match its transcript"
					: undefined;
		if (reason !== undefined || !ref?.sessionFile || !init) {
			lost.push({
				id,
				ownerId: ownerOf(sub, ref, subSessions),
				agentName: ref && init ? persistedAgentName(ref.displayName, init) : (init?.agent ?? id),
				task: init?.task ?? "",
				entries: sub.entries,
				reason: reason ?? "its registry entry does not match its transcript",
			});
			continue;
		}
		revivals.push({ id, ref, sessionFile: ref.sessionFile, init, entries: sub.entries });
	}
	return { revivals, lost };
}

/**
 * Register `revival`'s interrupted turn as a background job of its parent, telling it
 * which of its own children in `revivals` go on beside it.
 */
async function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): Promise<void> {
	const { id, ref, sessionFile, init } = revival;
	const agentName = persistedAgentName(ref.displayName, init);
	const steps = readStepProgress(revival.entries);
	const continuing = continuingOf(id, revivals);
	// Persist ownership before launching a revival: its transcript may remain
	// unchanged if the process dies inside ensureLive or restoreInterruptedTurn.
	session.sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
	await session.sessionManager.flush();
	manager.register(
		"task",
		id,
		async ({ signal }) => {
			let result: SingleResult;
			try {
				result = await runSubagentFollowUpTurn({
					id,
					agent: persistedAgentDefinition(ref.displayName, init),
					message: init.task,
					restore: true,
					continuing,
					steps,
					workPoolYieldItems: init.workPoolYieldItems,
					// A workpool worker's `session_init` keeps its first batch's keyed schema; the batch
					// it was cut off in is the one its items name, and its yields are keyed to those.
					outputSchema: init.workPoolYieldItems
						? buildWorkPoolOutputSchema(init.workPoolYieldItems)
						: init.outputSchema,
					outputSchemaMode: init.outputSchemaMode,
					signal,
					eventBus: options.eventBus,
					subagentEventBus: options.subagentEventBus,
					artifactsDir: path.dirname(sessionFile),
					maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
					...softRequestBudgetFor(agentName, session.settings),
				});
			} catch (error) {
				if (signal.aborted) throw error;
				throw new AsyncJobError(
					lostReport({
						id,
						ownerId: ref.parentId ?? MAIN_AGENT_ID,
						agentName,
						task: init.task,
						entries: revival.entries,
						reason: `its revival failed: ${errorMessage(error)}`,
					}),
				);
			}
			const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
			const structuredOutput = result.structuredOutput;
			if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
				throw new AsyncJobError(text, structuredOutput);
			}
			return structuredOutput ? { text, structured: structuredOutput } : text;
		},
		{ id, agentId: id, ownerId: ref.parentId },
	);
}
