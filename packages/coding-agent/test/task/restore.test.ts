import { afterEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	recordSessionActivation,
	SESSION_EXIT_CUSTOM_TYPE,
	type SessionExitData,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	recoverSubagents as recoverResumed,
	restoreSession,
	type SubagentRecovery,
} from "@oh-my-pi/pi-coding-agent/task/restore";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { taskResult } from "../helpers/Ucodingagen10";

function assistant(fields: Partial<AssistantMessage>): AssistantMessage {
	return { ...createAssistantMessage("all done"), model: "claude-sonnet-4-5", ...fields };
}

/** A turn the process died in, mid tool call (no result, no exit record). */
const cutOff: Message[] = [
	{ role: "user", content: "work", timestamp: Date.now() },
	assistant({
		content: [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.ts" } }],
		stopReason: "toolUse",
	}),
];
/** A turn that ended on the model's own answer. */
const finished: Message[] = [{ role: "user", content: "work", timestamp: Date.now() }, assistant({})];

/** Writes subagent `id`'s transcript under the main session `mainFile`, with its spawn contract. */
async function writeSubagent(
	mainFile: string,
	cwd: string,
	id: string,
	messages: Message[],
	agent?: string,
	parentToolCallId?: string,
): Promise<string> {
	const file = path.join(mainFile.slice(0, -6), `${id}.jsonl`);
	const manager = await SessionManager.open(file, undefined, undefined, {
		initialCwd: cwd,
		parentSession: mainFile,
		suppressBreadcrumb: true,
	});
	manager.appendSessionInit({
		systemPrompt: ["sub prompt"],
		task: `${id} task`,
		tools: ["read", "yield"],
		agent,
		parentToolCallId,
	});
	for (const message of messages) manager.appendMessage(message);
	await manager.close();
	return file;
}

describe("restoreSession (omp --restore)", () => {
	const ids = ["Cut", "Done", "Killed", "Fresh", "Kid"];
	let root: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		await root?.dispose();
		root = undefined;
		authStorage?.close();
		authStorage = undefined;
		for (const id of ids) AgentRegistry.global().unregister(id);
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function createRoot(sessionManager: SessionManager): Promise<AgentSession> {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected a bundled test model");
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		manager = new AsyncJobManager({});
		root = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: createMockModel({ handler: () => ({ content: ["done"] }) }).stream,
			}),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage),
			ownedAsyncJobManager: manager,
		});
		return root;
	}

	async function recoverSubagents(): Promise<string[]> {
		if (!root) throw new Error("Expected a root agent session");
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const outcome = await restoreSession(root);
		const job = manager?.getJob("Fresh");
		if (!job) throw new Error("Expected restored subagent job");
		await job.promise;
		return outcome.subagents;
	}

	it("goes on with each subagent cut off mid-turn as a job its parent receives, not with finished or killed ones", async () => {
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-subagents-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		setSystemTime();
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff, "scout");
		await writeSubagent(mainFile, cwd, "Done", finished);
		const killed = await writeSubagent(mainFile, cwd, "Killed", cutOff);
		await Bun.write(getAgentTombstonePath(killed), "");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);

		manager = new AsyncJobManager({});
		const delivered: string[] = [];
		manager.registerDeliverySink(MAIN_AGENT_ID, jobId => {
			delivered.push(jobId);
		});
		const result = taskResult("Cut", "Cut", {
			agentSource: "user",
			task: "Cut task",
			output: "finished after the restart",
		});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue(result);
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);

		expect(outcome).toEqual({ turn: true, subagents: ["Cut"], lost: [] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({
			id: "Cut",
			agent: { name: "Cut" },
			restore: true,
			message: "Cut task",
			softRequestBudget: 100,
		});
		await manager.getJob("Cut")!.promise;
		await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
		expect(delivered).toEqual(["Cut"]);
		await active.close();
	});

	it("does not restart an abandoned subagent after the parent ran a replacement in a later process", async () => {
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-stale-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		recordSessionActivation(main);
		await writeSubagent(mainFile, cwd, "Done", finished);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockResolvedValue({
			index: 0,
			id: "Fresh",
			agent: "Fresh",
			agentSource: "user",
			task: "Fresh task",
			exitCode: 0,
			output: "done",
			stderr: "",
			truncated: false,
			durationMs: 1,
			tokens: 0,
			requests: 1,
		});
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;

		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual(["Fresh"]);
		expect(followUp).toHaveBeenCalledTimes(1);
		await active.close();
	});

	it("tells each parent which of its spawning calls continue as restored children, so it does not spawn them again", async () => {
		setSystemTime(new Date("2026-10-12T00:00:00Z"));
		tempDir = TempDir.createSync("pi-restore-continuing-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		recordSessionActivation(main);
		setSystemTime(new Date("2026-10-12T00:01:00Z"));
		const cut = await writeSubagent(mainFile, cwd, "Cut", cutOff, undefined, "call_cut");
		await writeSubagent(cut, cwd, "Kid", cutOff, undefined, "call_kid");
		recordSessionActivation(main);
		await main.ensureOnDisk();
		await main.close();
		const active = await SessionManager.open(mainFile);
		setSystemTime();

		manager = new AsyncJobManager({});
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async ({ id }) => taskResult(id, id, { agentSource: "user", task: `${id} task` }));
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: active,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;

		expect((await restoreSession(session)).subagents).toEqual(["Cut", "Kid"]);
		expect(restoreTurn).toHaveBeenCalledWith({ call_cut: ["Cut"] });
		await Promise.all([manager.getJob("Cut")!.promise, manager.getJob("Kid")!.promise]);
		const continuing = Object.fromEntries(followUp.mock.calls.map(([options]) => [options.id, options.continuing]));
		expect(continuing).toEqual({ Cut: { call_kid: ["Kid"] }, Kid: {} });
		await active.close();
	});

	it("recovers a revived subagent when another process exits before its turn is written", async () => {
		tempDir = TempDir.createSync("pi-restore-revival-crash-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const original = SessionManager.create(cwd, path.join(cwd, "sessions"));
		original.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		recordSessionActivation(original);
		await original.ensureOnDisk();
		const mainFile = original.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		setSystemTime(new Date("2026-10-09T00:01:00Z"));
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		await original.close();

		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		const first = await SessionManager.open(mainFile);
		recordSessionActivation(first);
		const result = taskResult("Cut", "Cut", { agentSource: "user", task: "Cut task", output: "done" });
		const pending = Promise.withResolvers<typeof result>();
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementationOnce(() => pending.promise)
			.mockResolvedValue(result);
		manager = new AsyncJobManager({});
		const firstRun = {
			sessionManager: first,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;
		try {
			expect((await restoreSession(firstRun)).subagents).toEqual(["Cut"]);
			expect(followUp).toHaveBeenCalledTimes(1);
			await manager.dispose({ timeoutMs: 0 });
			await first.close();

			setSystemTime(new Date("2026-10-23T00:00:00Z"));
			const second = await SessionManager.open(mainFile);
			try {
				recordSessionActivation(second);
				manager = new AsyncJobManager({});
				const secondRun = {
					sessionManager: second,
					asyncJobManager: manager,
					settings: Settings.isolated(),
					restoreInterruptedTurn: async () => false,
				} as unknown as AgentSession;
				expect((await restoreSession(secondRun)).subagents).toEqual(["Cut"]);
				const job = manager.getJob("Cut");
				if (!job) throw new Error("Expected restored subagent job");
				await job.promise;
				expect(followUp).toHaveBeenCalledTimes(2);
			} finally {
				await second.close();
			}
		} finally {
			pending.resolve(result);
			await first.close();
		}
	});

	it("restores a cut-off subagent from a session created with /new in this process", async () => {
		tempDir = TempDir.createSync("pi-restore-new-session-");
		const cwd = tempDir.path();
		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		expect(await active.newSession()).toBe(true);
		const newFile = current.getSessionFile();
		if (!newFile) throw new Error("Expected a persisted new session");

		setSystemTime(new Date(Date.now() + 60_000));
		await writeSubagent(newFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date(Date.now() + 60_000));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("restores only work started after switching back to a previously abandoned session", async () => {
		tempDir = TempDir.createSync("pi-restore-switch-session-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-10-09T00:00:00Z"));
		const target = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(target);
		const targetFile = target.getSessionFile();
		if (!targetFile) throw new Error("Expected a persisted target session");
		setSystemTime(new Date("2026-10-10T00:00:00Z"));
		await writeSubagent(targetFile, cwd, "Cut", cutOff);
		await target.close();

		const current = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(current);
		const active = await createRoot(current);
		setSystemTime(new Date("2026-10-11T00:00:00Z"));
		expect(await active.switchSession(targetFile)).toBe(true);
		setSystemTime(new Date("2026-10-11T00:01:00Z"));
		await writeSubagent(targetFile, cwd, "Fresh", cutOff);
		setSystemTime(new Date("2026-10-22T00:00:00Z"));
		recordSessionActivation(current);

		expect(await recoverSubagents()).toEqual(["Fresh"]);
	});

	it("does not guess which legacy subagents were running without a recorded process boundary", async () => {
		tempDir = TempDir.createSync("pi-restore-legacy-");
		const cwd = tempDir.path();
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await writeSubagent(mainFile, cwd, "Cut", cutOff);
		recordSessionActivation(main);
		await main.close();

		manager = new AsyncJobManager({});
		const session = {
			sessionManager: { getSessionFile: () => mainFile, getEntries: () => main.getEntries() },
			asyncJobManager: manager,
			restoreInterruptedTurn: async () => true,
		} as unknown as AgentSession;

		expect(await restoreSession(session)).toEqual({ turn: true, subagents: [], lost: [] });
	});
});

describe("recoverSubagents (a resumed session after its process was stopped)", () => {
	let tempDir: TempDir | undefined;
	let manager: AsyncJobManager | undefined;
	let resumed: SessionManager | undefined;

	afterEach(async () => {
		setSystemTime();
		vi.restoreAllMocks();
		AgentRegistry.global().unregister("Tuna");
		await manager?.dispose({ timeoutMs: 1000 });
		manager = undefined;
		await resumed?.close();
		resumed = undefined;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	const sigterm = (at: string): SessionExitData => ({ reason: "sigterm", kind: "signal", recordedAt: at });

	/**
	 * The overlord restart: the parent spawned reviewer `Tuna`, ended its own turn and sat idle while
	 * `Tuna` kept working (one yielded finding, then a grep whose result it never answered); SIGTERM
	 * then stopped both, and the host resumed the parent with `--resume`, a new activation.
	 */
	async function stopMidReview(isolated: boolean): Promise<void> {
		tempDir = TempDir.createSync("pi-resume-lost-child-");
		const cwd = tempDir.path();
		setSystemTime(new Date("2026-12-13T11:48:44Z"));
		const main = SessionManager.create(cwd, path.join(cwd, "sessions"));
		recordSessionActivation(main);
		main.appendMessage({ role: "user", content: "review PR #68", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");

		setSystemTime(new Date("2026-12-13T17:37:53Z"));
		const file = path.join(mainFile.slice(0, -6), "Tuna.jsonl");
		const child = await SessionManager.open(file, undefined, undefined, {
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		});
		child.appendSessionInit({
			systemPrompt: ["reviewer prompt"],
			task: "Review PR #68",
			tools: ["bash", "yield"],
			agent: "reviewer",
			parentToolCallId: "call_spawn",
			isolated,
		});
		child.appendMessage({ role: "user", content: "Review PR #68", timestamp: Date.now() });
		child.appendMessage(
			assistant({
				content: [{ type: "toolCall", id: "call_y", name: "yield", arguments: {} }],
				stopReason: "toolUse",
			}),
		);
		child.appendMessage({
			role: "toolResult",
			toolCallId: "call_y",
			toolName: "yield",
			content: [{ type: "text", text: "recorded" }],
			details: { status: "success", type: ["findings"], data: { finding: "reload drops HISTORY" } },
			isError: false,
			timestamp: Date.now(),
		});
		setSystemTime(new Date("2026-12-13T18:31:31Z"));
		child.appendMessage(
			assistant({
				content: [
					{ type: "text", text: "Checking whether reload re-reads the history fold." },
					{ type: "toolCall", id: "call_g", name: "bash", arguments: { command: "grep -rn reload web/src" } },
				],
				stopReason: "toolUse",
			}),
		);
		child.appendMessage({
			role: "toolResult",
			toolCallId: "call_g",
			toolName: "bash",
			content: [{ type: "text", text: "web/src/reload.ts:12" }],
			isError: false,
			timestamp: Date.now(),
		});

		setSystemTime(new Date("2026-12-13T18:31:02Z"));
		main.appendMessage(assistant({ content: [{ type: "text", text: "Recording the verdict." }] }));
		setSystemTime(new Date("2026-12-13T18:31:48Z"));
		child.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, sigterm("2026-12-13T18:31:48.979Z"));
		await child.close();
		main.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, sigterm("2026-12-13T18:31:48.980Z"));
		await main.ensureOnDisk();
		await main.close();

		setSystemTime(new Date("2026-12-13T18:32:11Z"));
		resumed = await SessionManager.open(mainFile);
		recordSessionActivation(resumed);
		setSystemTime();
	}

	async function resume(): Promise<{
		outcome: SubagentRecovery;
		delivered: Map<string, string>;
		restoreTurn: Mock<() => Promise<boolean>>;
	}> {
		manager = new AsyncJobManager({});
		const delivered = new Map<string, string>();
		manager.registerDeliverySink(MAIN_AGENT_ID, (jobId, text) => {
			delivered.set(jobId, text);
		});
		const restoreTurn = vi.fn(async () => true);
		const session = {
			sessionManager: resumed,
			asyncJobManager: manager,
			settings: Settings.isolated(),
			restoreInterruptedTurn: restoreTurn,
		} as unknown as AgentSession;
		const outcome = await recoverResumed(session);
		await manager.getJob("Tuna")?.promise.catch(() => undefined);
		await manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID } });
		return { outcome, delivered, restoreTurn };
	}

	it("revives a child cut off mid-turn as its idle parent's job and delivers its answer", async () => {
		await stopMidReview(false);
		const followUp = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockResolvedValue(
				taskResult("Tuna", "reviewer", { agentSource: "user", task: "Review PR #68", output: "verdict: approve" }),
			);

		const { outcome, delivered, restoreTurn } = await resume();

		expect(outcome).toEqual({ subagents: ["Tuna"], lost: [] });
		expect(followUp).toHaveBeenCalledTimes(1);
		expect(followUp.mock.calls[0]![0]).toMatchObject({ id: "Tuna", restore: true, message: "Review PR #68" });
		expect(restoreTurn).not.toHaveBeenCalled();
		expect([...delivered.keys()]).toEqual(["Tuna"]);
		expect(delivered.get("Tuna")).toContain("verdict: approve");
	});

	it("reports a child that cannot be revived to its parent as a failed task with what it had produced", async () => {
		await stopMidReview(true);
		const followUp = vi.spyOn(executorModule, "runSubagentFollowUpTurn");

		const { outcome, delivered } = await resume();

		expect(outcome).toEqual({ subagents: [], lost: ["Tuna"] });
		expect(followUp).not.toHaveBeenCalled();
		expect(manager?.getJob("Tuna")?.status).toBe("failed");
		const report = delivered.get("Tuna") ?? "";
		expect(report).toContain('status="failed');
		expect(report).toContain("isolated worktree");
		expect(report).toContain("2 requests");
		expect(report).toContain("reload drops HISTORY");
		expect(report).toContain("Checking whether reload re-reads the history fold.");
	});

	it("reports a child whose revival fails with what it had produced, not only the error", async () => {
		await stopMidReview(false);
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockRejectedValue(new Error("model unavailable"));

		const { outcome, delivered } = await resume();

		expect(outcome).toEqual({ subagents: ["Tuna"], lost: [] });
		const report = delivered.get("Tuna") ?? "";
		expect(report).toContain("its revival failed: model unavailable");
		expect(report).toContain("reload drops HISTORY");
		expect(report).toContain("Checking whether reload re-reads the history fold.");
	});
});
