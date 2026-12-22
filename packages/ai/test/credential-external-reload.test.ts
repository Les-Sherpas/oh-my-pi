import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import { diskAuthFixture, oauthCredential, seededAuthStore } from "./helpers/uai1";

function oauthRow(id: number): StoredAuthCredential {
	const credential: AuthCredential = {
		type: "oauth",
		access: `access-${id}`,
		refresh: `refresh-${id}`,
		expires: Date.now() + 60 * 60_000,
		accountId: `account-${id}`,
	};
	return { id, provider: "anthropic", credential, disabledCause: null };
}

interface ExternalStore {
	store: AuthCredentialStore;
	/** Simulates another process committing a credential row. */
	commitExternally: (row: StoredAuthCredential) => void;
	/** Simulates another process deleting a credential row. */
	removeExternally: (id: number) => void;
	/** Blocks written through the store, keyed `credentialId:blockScope`. */
	blocks: Map<string, number>;
}

function makeExternallyMutableStore(rows: StoredAuthCredential[]): ExternalStore {
	const blocks = new Map<string, number>();
	let externalCommitPending = false;
	const remove = (id: number): boolean => {
		const at = rows.findIndex(row => row.id === id);
		if (at < 0) return false;
		rows.splice(at, 1);
		return true;
	};
	const store = seededAuthStore(rows, {
		deleteAuthCredential: async id => remove(id),
		getCredentialBlock: (credentialId: number, _providerKey: string, blockScope: string) =>
			blocks.get(`${credentialId}:${blockScope}`),
		upsertCredentialBlock: block => {
			blocks.set(`${block.credentialId}:${block.blockScope}`, block.blockedUntilMs);
		},
		// Mirrors SqliteAuthCredentialStore: true exactly once per external commit.
		pollExternalChanges: () => {
			if (!externalCommitPending) return false;
			externalCommitPending = false;
			return true;
		},
		acknowledgeLocalChanges() {},
	});
	return {
		store,
		blocks,
		commitExternally: row => {
			rows.push(row);
			externalCommitPending = true;
		},
		removeExternally: id => {
			remove(id);
			externalCommitPending = true;
		},
	};
}

describe("credential pool visibility across processes", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	const provider = "anthropic";
	const session = "session-1";
	const error = Object.assign(new Error("429 usage limit reached"), { status: 429 });

	async function setup(ids: number[] = [], options: ConstructorParameters<typeof AuthStorage>[1] = {}) {
		const db = makeExternallyMutableStore(ids.map(oauthRow));
		const listRows = db.store.listAuthCredentials.bind(db.store);
		const list = spyOn(db.store, "listAuthCredentials");
		const storage = new AuthStorage(db.store, { configValueResolver: async value => value, ...options });
		storages.push(storage);
		await storage.credentials.reload();
		return {
			...db,
			storage,
			list,
			listRows,
			key: () => storage.keys.get(provider, session),
			rotate: () => storage.limits.rotate(provider, session, { error }),
		};
	}

	it("rotates onto an account another process added mid-session", async () => {
		const { key, rotate, commitExternally } = await setup([1]);
		expect(await key()).toBe("access-1"); // Pin the failing session to account 1.
		expect((await rotate()).switched).toBe(false);
		commitExternally(oauthRow(2));
		expect((await rotate()).switched).toBe(true);
		expect(await key()).toBe("access-2");
	});

	it.each<[string, (storage: AuthStorage) => Promise<string | undefined>]>([
		["key selection", storage => storage.keys.get(provider, session)],
		["non-refreshing discovery", async storage => storage.keys.peek(provider)],
		["OAuth access", async storage => (await storage.oauth.access(provider, session))?.accessToken],
	])("sees an externally added account through %s", async (_name, get) => {
		const { storage, commitExternally } = await setup();
		expect(await get(storage)).toBeUndefined();
		commitExternally(oauthRow(1));
		expect(await get(storage)).toBe("access-1");
	});

	it.each(["explicit reload", "poll"] as const)("makes a poll wait for an in-flight %s", async firstRead => {
		const { storage, store, commitExternally } = await setup([1]);
		const events: Array<string | undefined> = [];
		storage.credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
		commitExternally({ ...oauthRow(1), id: 2 });
		commitExternally(oauthRow(3));
		// Hold the first read at duplicate pruning, after it consumes the peer commit.
		const started = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const deleteCredential = store.deleteAuthCredential.bind(store);
		spyOn(store, "deleteAuthCredential").mockImplementation(async (id, cause) => {
			started.resolve();
			await gate.promise;
			return deleteCredential(id, cause);
		});

		const first = firstRead === "explicit reload" ? storage.credentials.reload() : storage.credentials.poll();
		await started.promise;
		const second = storage.credentials.poll().then(() => storage.credentials.list(provider).length);
		// setImmediate runs once every queued microtask ran: a second poll that does not wait has settled by then.
		const drained = Promise.withResolvers<void>();
		setImmediate(drained.resolve);
		await drained.promise;
		gate.resolve();

		await first;
		expect(await second).toBe(2);
		expect(events).toEqual([provider]);
	});

	it.each(["before", "after"] as const)("reports a peer commit made %s reading the rows", async timing => {
		const { storage, list, listRows, commitExternally } = await setup();
		const events: Array<string | undefined> = [];
		storage.credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
		list.mockImplementationOnce(() => {
			if (timing === "before") commitExternally(oauthRow(1));
			const rows = listRows();
			if (timing === "after") commitExternally(oauthRow(1));
			return rows;
		});

		await storage.credentials.reload();
		expect(storage.credentials.getOAuth(provider)?.accountId).toBe("account-1");
		expect(await storage.credentials.poll()).toBe(false);
		expect(events).toEqual([provider]);
	});

	it.each(["reload", "poll"] as const)("retries a peer revision after %s fails to read the rows", async firstRead => {
		const { storage, list, commitExternally } = await setup();
		const { credentials } = storage;
		const events: Array<string | undefined> = [];
		credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
		commitExternally(oauthRow(1));
		const failure = new Error("credential rows temporarily unavailable");
		list.mockImplementationOnce(() => {
			throw failure;
		});

		await expect(credentials[firstRead]()).rejects.toThrow(failure);
		expect(credentials.has(provider)).toBe(false);
		expect(events).toEqual([]);
		expect(await credentials.poll()).toBe(true);
		expect(credentials.getOAuth(provider)?.accountId).toBe("account-1");
		expect(await credentials.poll()).toBe(false);
		expect(events).toEqual([provider]);
	});

	it("keeps a peer revision pending when the rows fail policy validation", async () => {
		const email = "shared@example.com";
		const { storage, list, listRows, commitExternally } = await setup([], {
			accountPolicies: [{ provider, account: { email }, priority: 1 }],
		});
		const row = (id: number): StoredAuthCredential => ({
			...oauthRow(id),
			credential: oauthCredential(id, { accountId: `account-${id}`, email, orgId: `org-${id}` }),
		});
		const { credentials } = storage;
		const events: Array<string | undefined> = [];
		credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
		commitExternally(row(1));
		list.mockImplementationOnce(() => [...listRows(), row(2)]);

		await expect(credentials.reload()).rejects.toThrow("matches 2 stored OAuth accounts");
		expect(credentials.has(provider)).toBe(false);
		expect(events).toEqual([]);
		expect(await credentials.poll()).toBe(true);
		expect(credentials.getOAuth(provider)?.accountId).toBe("account-1");
		expect(events).toEqual([provider]);
	});

	it("does not reload when no other process committed", async () => {
		const { list, rotate } = await setup([1, 2]);
		const afterInitialLoad = list.mock.calls.length;
		await rotate();
		// An unchanged store only reads PRAGMA data_version; it does not re-list.
		expect(list).toHaveBeenCalledTimes(afterInitialLoad);
	});

	it("does not blame a sibling when another process deletes the pinned account", async () => {
		const { key, rotate, removeExternally, blocks } = await setup([1, 2]);
		expect(await key()).toBe("access-1");
		removeExternally(1);
		expect((await rotate()).switched).toBe(false);
		expect([...blocks.keys()].filter(key => key.startsWith("2:"))).toEqual([]);
	});

	it("keeps a block on its own account after another process removes an earlier row", async () => {
		const { storage, removeExternally } = await setup([1, 2, 3], {
			usageProviderResolver: () => undefined,
			rankingStrategyResolver: () => undefined,
		});
		const limited = { retryAfterMs: 60 * 60_000, credentialId: 2 };
		expect((await storage.limits.markReached(provider, undefined, limited)).switched).toBe(true);
		removeExternally(1); // The pool shifts, but account 2's block must not shift to account 3.
		expect((await storage.limits.markReached(provider, undefined, limited)).switched).toBe(true);
		expect(await storage.keys.get(provider)).toBe("access-3");
	});
});

describe("explicit reload generation events", () => {
	const fixture = diskAuthFixture();
	const provider = "anthropic";

	it("reports exactly the changed provider for a peer login and logout, without repeating on poll", async () => {
		const { credentials } = fixture.auth;
		await credentials.set("openai", oauthCredential("unchanged", { accountId: "unchanged" }));
		await credentials.reload();

		const events: Array<string | undefined> = [];
		credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
		const peer = new AuthStorage(await SqliteAuthCredentialStore.open(fixture.dbPath));
		try {
			const credential = oauthCredential("peer", { accountId: "peer" });
			await peer.credentials.set(provider, credential);
			await credentials.reload();
			expect(credentials.getOAuth(provider)?.accountId).toBe("peer");
			expect(events).toEqual([provider]);
			expect(await credentials.poll()).toBe(false);

			await peer.credentials.remove(provider);
			await credentials.reload();
			expect(credentials.has(provider)).toBe(false);
			expect(credentials.has("openai")).toBe(true);
			expect(await credentials.poll()).toBe(false);
			expect(events).toEqual([provider, provider]);
		} finally {
			peer.close();
		}
	});

	it("keeps local OAuth login, rotation, and logout notifications unqualified", async () => {
		const { credentials } = fixture.auth;
		await credentials.reload();
		const events: Array<string | undefined> = [];
		credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));

		for (const version of ["initial", "rotated"]) {
			await credentials.upsert(provider, oauthCredential(version, { accountId: "local" }));
			await credentials.reload();
		}
		await credentials.remove(provider);
		await credentials.reload();

		expect(await credentials.poll()).toBe(false);
		expect(events).toEqual([undefined, undefined, undefined]);
	});

	it("notifies about a peer block without attributing a simultaneous pause filter to the peer", async () => {
		const { credentials } = fixture.auth;
		const paused = "yolo-auto";
		const shutdown = Date.parse("2026-12-18T00:00:00Z");
		const peer = await SqliteAuthCredentialStore.open(fixture.dbPath);
		try {
			setSystemTime(shutdown - 1);
			await credentials.set(paused, { type: "api_key", key: "test-key" });
			const [account] = await credentials.upsert(provider, oauthCredential("blocked"));
			await credentials.reload();
			expect(credentials.has(paused)).toBe(true);

			const events: Array<string | undefined> = [];
			credentials.onGeneration((_generation, externalProvider) => events.push(externalProvider));
			peer.upsertCredentialBlock({
				credentialId: account.id,
				providerKey: `${provider}:oauth`,
				blockScope: "",
				blockedUntilMs: shutdown + 60_000,
			});

			await credentials.reload();
			expect(events).toEqual([undefined]); // A block-only peer commit still notifies snapshot subscribers.

			setSystemTime(shutdown);
			peer.upsertCredentialBlock({
				credentialId: account.id,
				providerKey: `${provider}:oauth`,
				blockScope: "",
				blockedUntilMs: shutdown + 120_000,
			});
			await credentials.reload();
			expect(credentials.has(paused)).toBe(false);
			expect(events).toEqual([undefined, undefined]);
			expect(await credentials.poll()).toBe(false);
		} finally {
			setSystemTime();
			peer.close();
		}
	});
});
