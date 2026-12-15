import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AGENT_DIR_SHARED_GROUP_ENV, TempDir } from "@oh-my-pi/pi-utils";

const saved = process.env[AGENT_DIR_SHARED_GROUP_ENV];

afterEach(() => {
	AgentStorage.close();
	if (saved === undefined) delete process.env[AGENT_DIR_SHARED_GROUP_ENV];
	else process.env[AGENT_DIR_SHARED_GROUP_ENV] = saved;
});

async function openBoth(dbPath: string): Promise<void> {
	await AgentStorage.open(dbPath);
	const auth = await SqliteAuthCredentialStore.open(dbPath);
	auth.close();
}

describe.skipIf(process.platform === "win32")("agent dir modes", () => {
	test("a group-shared agent dir keeps group access and drops other access on every open", async () => {
		process.env[AGENT_DIR_SHARED_GROUP_ENV] = "1";
		await using temp = await TempDir.create("omp-shared-agent-dir-");
		const dir = temp.join("agent");
		const dbPath = temp.join("agent", "agent.db");
		fs.mkdirSync(dir, { mode: 0o700 });
		fs.chmodSync(dir, 0o755);
		fs.writeFileSync(dbPath, "");
		fs.chmodSync(dbPath, 0o644);

		await openBoth(dbPath);

		expect(fs.statSync(dir).mode & 0o7777).toBe(0o2770);
		expect(fs.statSync(dbPath).mode & 0o7777).toBe(0o660);
	});

	test("without the opt-in the agent dir and db go back to owner-only", async () => {
		delete process.env[AGENT_DIR_SHARED_GROUP_ENV];
		await using temp = await TempDir.create("omp-shared-agent-dir-");
		const dir = temp.join("agent");
		const dbPath = temp.join("agent", "agent.db");
		fs.mkdirSync(dir, { mode: 0o700 });
		fs.chmodSync(dir, 0o2770);
		fs.writeFileSync(dbPath, "");
		fs.chmodSync(dbPath, 0o660);

		await openBoth(dbPath);

		expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
	});
});
