/**
 * A parent with its own deadline gives a child a shorter wall-clock cap per spawn
 * (`maxRuntimeMs`). The cap reaches the child's executor, and it can only tighten
 * the operator's `task.maxRuntimeMs`, never lift it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { resolveSpawnMaxRuntimeMs } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { getTaskSchema } from "@oh-my-pi/pi-coding-agent/task/types";
import { mockDiscovery, taskResult, taskSession, testAgent } from "../helpers/Ucodingagen10";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	resetSettingsForTest();
});

describe("resolveSpawnMaxRuntimeMs", () => {
	it.each([
		// [operator task.maxRuntimeMs, per-spawn request, effective cap]
		[0, undefined, 0], // neither set: no cap
		[2_700_000, undefined, 2_700_000], // the operator cap alone
		[0, 900_000, 900_000], // a spawn cap with no operator cap
		[2_700_000, 900_000, 900_000], // a spawn cap tightens the operator cap
		[900_000, 2_700_000, 900_000], // a spawn cap never lifts the operator cap
		[900_000, 0, 900_000], // a zero spawn cap means "unset", not "unlimited"
	] as Array<[number, number | undefined, number]>)(
		"operator %p, spawn %p → %p",
		(configured, requested, expected) => {
			expect(resolveSpawnMaxRuntimeMs(configured, requested)).toBe(expected);
		},
	);
});

describe("task maxRuntimeMs parameter", () => {
	it("accepts a positive integer and refuses zero or a fraction", () => {
		const schema = getTaskSchema({ isolationEnabled: false, batchEnabled: true });
		const item = { agent: "worker", task: "t", solutionSpace: "s" };
		const accepted = schema({ context: "c", tasks: [{ ...item, maxRuntimeMs: 900_000 }] });
		expect(accepted).toMatchObject({ tasks: [{ maxRuntimeMs: 900_000 }] });
		for (const bad of [0, 1.5]) {
			expect(schema({ context: "c", tasks: [{ ...item, maxRuntimeMs: bad }] }) instanceof type.errors).toBe(true);
		}
	});

	it.each([
		["flat", { agent: "worker", task: "Review.", solutionSpace: "s", maxRuntimeMs: 900_000 }, 900_000],
		[
			"batch",
			{ context: "c", tasks: [{ agent: "worker", task: "Review.", solutionSpace: "s", maxRuntimeMs: 900_000 }] },
			900_000,
		],
		[
			"flat above the operator cap",
			{ agent: "worker", task: "Review.", solutionSpace: "s", maxRuntimeMs: 9e9 },
			2_700_000,
		],
	])("hands the child's executor the effective cap (%s)", async (_lane, params, expected) => {
		mockDiscovery([testAgent("worker")]);
		const run = vi
			.spyOn(executorModule, "runSubprocess")
			.mockImplementation(async options => taskResult(options.id, options.agent.name));

		const tool = await TaskTool.create(taskSession({ "task.maxRuntimeMs": 2_700_000 }));
		await tool.execute("tc-runtime", params as TaskParams);

		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[0].maxRuntimeMs).toBe(expected);
	});
});
