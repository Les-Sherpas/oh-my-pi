import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentCacheDir, logger, openSqliteDatabaseSync, stableStringifyJson } from "@oh-my-pi/pi-utils";
import { isSameModelTurn } from "../providers/transform-messages";
import type { AssistantMessage, Model } from "../types";
import { createOpenAIResponsesHistoryPayload } from "../utils";

const MAX_ISSUED_ITEMS = 32_768;

export interface CodexResponsesReplay {
	record(message: AssistantMessage, items: readonly object[]): void;
	restore(message: AssistantMessage, items: Record<string, unknown>[]): void;
}

/**
 * Responses input items do not name their producing model. Remember digests of items actually issued by
 * this gateway, not caller assertions or provider data. The agent-local database survives one-shot stdio
 * children; the bounded journal only recognizes exact echoes to the same resolved model and endpoint.
 */
export class CodexResponsesReplayStore {
	#db: Database | undefined;

	forModel(model: Model, client: string | undefined): CodexResponsesReplay {
		const scope = JSON.stringify([model.provider, model.api, model.id, model.baseUrl, client]);
		const key = (item: object): string =>
			new Bun.CryptoHasher("sha256").update(scope).update(stableStringifyJson(item)).digest("hex");
		return {
			record: (message, items) => {
				if (items.length === 0 || !isSameModelTurn(message, model)) return;
				const db = this.#open();
				const insert = db.query("INSERT OR REPLACE INTO issued (digest) VALUES (?)");
				db.transaction(() => {
					let newest = 0;
					for (const item of items) newest = Number(insert.run(key(item)).lastInsertRowid);
					if (newest > MAX_ISSUED_ITEMS) {
						db.query("DELETE FROM issued WHERE rowid <= ?").run(newest - MAX_ISSUED_ITEMS);
					}
				})();
			},
			restore: (message, items) => {
				const issued = this.#open().query("SELECT 1 FROM issued WHERE digest = ?");
				// A parsed assistant turn may have absorbed several items. Do not relabel a mixed turn.
				if (!items.every(item => issued.get(key(item)) !== null)) return;
				message.api = model.api;
				message.provider = model.provider;
				message.model = model.id;
				message.providerPayload = createOpenAIResponsesHistoryPayload(model.provider, items);
			},
		};
	}

	close(): void {
		this.#db?.close();
		this.#db = undefined;
	}

	#open(): Database {
		if (this.#db) return this.#db;
		const dir = path.join(getAgentCacheDir(), "codex-responses-replay");
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = path.join(dir, "issued.db");
		return (this.#db = openSqliteDatabaseSync(file, db => {
			if (process.platform !== "win32") {
				try {
					if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
				} catch (error) {
					logger.warn("Failed to harden permissions", { path: file, mode: "600", error: String(error) });
				}
			}
			db.run("CREATE TABLE IF NOT EXISTS issued (digest TEXT NOT NULL UNIQUE)");
			return db;
		}));
	}
}
