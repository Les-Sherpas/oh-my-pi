import { expect, test } from "bun:test";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { spec, withTempDir } from "./helpers/ucatalog2";

test("authoritative reasoning keeps a live false over the bundled dial through a failed-refresh cache merge", async () => {
	const bundled = spec("openai-completions", "custom", "future-model", {
		reasoning: true,
		thinking: { mode: "effort", efforts: [Effort.High] },
	});
	let fail = false;
	const fetchDynamicModels = async () => (fail ? null : [{ ...bundled, reasoning: false, thinking: undefined }]);
	const base = { providerId: "custom", staticModels: [bundled], fetchDynamicModels };
	await withTempDir(async dir => {
		// Default merge behavior stays additive for discovery that omits capabilities.
		const additive = await resolveProviderModels({ ...base, cacheDbPath: path.join(dir, "additive.db") }, "online");
		expect(additive.models[0]?.reasoning).toBe(true);

		// The failing pass merges the cached live row back over the bundled one.
		const options = { ...base, cacheDbPath: path.join(dir, "authoritative.db"), dynamicReasoningAuthoritative: true };
		for (const failing of [false, true]) {
			fail = failing;
			const { models, stale } = await resolveProviderModels(options, "online");
			expect(stale).toBe(failing);
			expect(models[0]?.reasoning).toBe(false);
			expect(models[0]?.thinking).toBeUndefined();
		}
	});
});

test("models.dev alone cannot replace a newly published provider roster", async () => {
	const providerId = "custom";
	const live = spec("openai-completions", providerId, "provider-only");
	const fallback = spec("openai-completions", providerId, "fallback-only");
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "models.db");
		const base = { providerId, cacheDbPath, dynamicModelsAuthoritative: true, staticModels: [] };
		const started = Promise.withResolvers<void>();
		const released = Promise.withResolvers<null>();
		const reader = resolveProviderModels(
			{
				...base,
				fetchDynamicModels: () => {
					started.resolve();
					return released.promise;
				},
				modelsDev: { fetch: async () => ({}), map: () => [fallback] },
			},
			"online",
		);
		try {
			await started.promise;
			await resolveProviderModels({ ...base, fetchDynamicModels: async () => [live] }, "online");
		} finally {
			released.resolve(null);
			await reader;
		}
		expect((await reader).models.map(model => model.id)).toEqual([live.id]);
		expect(readModelCache(providerId, 120_000, Date.now, cacheDbPath)?.authoritative).toBe(true);
	});
});

test.each(["unchanged", "changed"] as const)(
	"models.dev alone preserves the roster and retry interval with %s static models",
	async staticCatalog => {
		const providerId = "custom";
		const live = spec("openai-completions", providerId, "provider-only");
		const fallback = spec("openai-completions", providerId, "fallback-only");
		await withTempDir(async dir => {
			const cacheDbPath = path.join(dir, "models.db");
			const time = Date.now();
			let now = time;
			let calls = 0;
			const options = {
				providerId,
				cacheDbPath,
				now: () => now,
				dynamicModelsAuthoritative: true,
				staticModels: [spec("openai-completions", providerId, "bundled-before")],
				fetchDynamicModels: async () => (++calls === 1 ? [live] : null),
				modelsDev: { fetch: async () => ({}), map: () => [fallback] },
			};
			await resolveProviderModels(options, "online");
			const current =
				staticCatalog === "unchanged"
					? options
					: { ...options, staticModels: [spec("openai-completions", providerId, "bundled-after")] };
			now = time + 3 * 60 * 60 * 1000;
			expect((await resolveProviderModels(current, "online-if-uncached")).models.map(model => model.id)).toEqual([
				live.id,
			]);
			expect(readModelCache(providerId, 120_000, () => now, cacheDbPath)).toMatchObject({
				fresh: true,
				authoritative: false,
			});
			const retry = (await resolveProviderModels(current, "online-if-uncached")).models.map(model => model.id);
			expect(retry).toContain(live.id);
			expect(retry).not.toContain(fallback.id);
			expect(calls).toBe(2);
		});
	},
);
