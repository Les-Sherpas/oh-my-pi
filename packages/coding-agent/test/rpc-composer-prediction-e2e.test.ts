import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { rejectionOf } from "./helpers/rejection";

const command = [process.execPath, path.join(import.meta.dir, "fixtures", "composer-prediction-rpc-agent.ts")];

describe("RPC composer predictions", () => {
	let client: RpcClient | undefined;
	let directory: string | undefined;

	afterEach(async () => {
		await client?.stop();
		client = undefined;
		if (directory) await removeWithRetries(directory);
		directory = undefined;
	});

	async function start() {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-composer-prediction-"));
		const rpc = new RpcClient({
			command,
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		client = rpc;
		const offers: Array<readonly string[] | null> = [];
		const waiters: Array<() => void> = [];
		rpc.onComposerPrediction(choices => {
			offers.push(choices);
			for (const resolve of waiters.splice(0)) resolve();
		});
		/** Resolves once `offers` has `count` frames. */
		const offerCount = async (count: number) => {
			while (offers.length < count) {
				const { promise, resolve } = Promise.withResolvers<void>();
				waiters.push(resolve);
				await promise;
			}
		};
		const sideTurns = async () => {
			const text = await Bun.file(path.join(directory!, "ephemeral-turns"))
				.text()
				.catch(() => "");
			return text.split("\n").filter(Boolean).length;
		};
		await rpc.start();
		return { rpc, offers, offerCount, sideTurns };
	}

	test("offers nothing, and bills nothing, until the host first reads the offer", async () => {
		const { rpc, offers, sideTurns } = await start();
		expect(rpc.supportsComposerPredictions).toBe(true);

		await rpc.prompt("hello");
		await rpc.waitForSettled();

		expect(offers).toEqual([]);
		expect(await sideTurns()).toBe(0);
		expect(await rpc.getComposerPrediction()).toBeNull();
	}, 30_000);

	test("bills one offer after a loop settles, none between its turns", async () => {
		const { rpc, offers, offerCount, sideTurns } = await start();
		expect(await rpc.getComposerPrediction()).toBeNull();

		await rpc.prompt("/loop 2 say hello");
		await rpc.waitForSettled();
		await offerCount(1);

		expect((await rpc.getState()).loop).toBeNull();
		expect(offers).toEqual([["run the tests", "show the diff"]]);
		expect(await sideTurns()).toBe(1);
	}, 30_000);

	test("restores a journaled offer when a pending loop ends after navigating back", async () => {
		const { rpc, offers, offerCount, sideTurns } = await start();
		await rpc.getComposerPrediction();
		await rpc.prompt("hello");
		await offerCount(1);
		const entryId = (await rpc.getEntries()).entries.findLast(entry => entry.type === "model_usage")!.id;

		const conditionStarted = Promise.withResolvers<void>();
		const halt = Promise.withResolvers<void>();
		await using gate = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch() {
				conditionStarted.resolve();
				await halt.promise;
				return new Response(null, { status: 409 });
			},
		});
		await Bun.write(
			path.join(directory!, "loop-condition.ts"),
			`process.exit((await fetch(${JSON.stringify(gate.url.href)})).ok ? 0 : 1);`,
		);
		try {
			await rpc.prompt("/loop 2 --while 'bun loop-condition.ts' again");
			await conditionStarted.promise;
			expect(await rpc.navigateTree(entryId)).toEqual({ cancelled: false });
			expect(await rpc.getComposerPrediction()).toBeNull();
		} finally {
			halt.resolve();
		}
		await rpc.waitForSettled();
		expect(await rpc.getComposerPrediction()).toEqual(offers[0]);
		expect(await sideTurns()).toBe(1);
	}, 30_000);

	test("pushes each completed turn's offer, retires it when the next turn starts, and takes shown and accepted reports", async () => {
		const { rpc, offers, offerCount, sideTurns } = await start();
		expect(await rpc.getComposerPrediction()).toBeNull();

		await rpc.prompt("hello");
		await offerCount(1);
		expect(offers).toEqual([["run the tests", "show the diff"]]);
		expect(await rpc.getComposerPrediction()).toEqual(["run the tests", "show the diff"]);
		await rpc.composerPredictionShown();
		await rpc.composerPredictionAccepted(1);
		// A rank the offer does not have is ignored, as the TUI ignores an insert it cannot match.
		await rpc.composerPredictionAccepted(5);
		expect(await rejectionOf(rpc.composerPredictionAccepted(-1))).toMatchObject({
			message: expect.stringContaining("rank"),
		});

		await rpc.prompt("again");
		await offerCount(3);
		expect(offers).toEqual([["run the tests", "show the diff"], null, ["run the tests", "show the diff"]]);
		expect(await sideTurns()).toBe(2);

		await rpc.newSession();
		await offerCount(4);
		expect(offers.at(-1)).toBeNull();
		expect(await rpc.getComposerPrediction()).toBeNull();
	}, 30_000);
});
