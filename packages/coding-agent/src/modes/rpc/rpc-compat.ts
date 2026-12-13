import { stringifyJsonLine } from "@oh-my-pi/pi-utils";
import type { SessionEntry } from "../../session/session-entries";

/**
 * Slice canonical append-history for the Pi-compatible `get_entries` command.
 *
 * Delegates to the canonical `SessionManager` entry list (append order) and
 * applies only the `since` cursor — never a second history/indexing layer.
 *
 * - no `since` → all entries in append order;
 * - `since` → entries strictly after the matching durable entry;
 * - unknown `since` → throws; the caller maps it to an explicit RPC failure;
 * - always passes through the current `leafId` unchanged.
 */
export function selectRpcEntries(
	entries: readonly SessionEntry[],
	leafId: string | null,
	since?: string,
): { entries: SessionEntry[]; leafId: string | null } {
	if (since === undefined) return { entries: [...entries], leafId };
	const index = entries.findIndex(entry => entry.id === since);
	if (index === -1) throw new Error(`Unknown entries cursor: ${since}`);
	return { entries: entries.slice(index + 1), leafId };
}

/** Entries one paged `get_entries` call returns when it names no `limit`. */
const DEFAULT_RPC_ENTRIES_PAGE_LIMIT = 100;
/** Largest `limit` a caller may ask for. */
const MAX_RPC_ENTRIES_PAGE_LIMIT = 256;
/**
 * UTF-8 budget one page may spend on `entries`, measured on the escaped JSON the
 * frame actually carries: 768 KiB leaves the response envelope room inside v1's
 * 1 MiB frame (`MAX_RPC_FRAME_BYTES`).
 */
const MAX_RPC_ENTRIES_PAGE_BYTES = 768 * 1024;

/** Machine-readable reasons a paged `get_entries` request can fail; carried as `code` on the error response. */
export type RpcEntriesPageErrorCode = "unknown_since" | "unknown_before" | "invalid_limit";

/** Paging failure that maps to a structured wire `code`, so callers react without matching message text. */
export class RpcEntriesPageError extends Error {
	constructor(
		message: string,
		readonly code: RpcEntriesPageErrorCode,
	) {
		super(message);
		this.name = "RpcEntriesPageError";
	}
}

export interface RpcEntriesPageOptions {
	/** Durable entry id; keeps the entries strictly after it, exactly as {@link selectRpcEntries} does. */
	since?: string;
	/** Durable entry id; keeps the entries strictly older than it, so a caller can walk backward. */
	before?: string;
	/** Entries one page may hold. Naming it (or `before`) is what asks for a page at all. */
	limit?: number;
}

export interface RpcEntriesPage {
	/**
	 * Append order, oldest first, whatever paging selected: `entries[0]` is the
	 * page's oldest entry (the next `before`) and `entries.at(-1)` its newest
	 * (the next `since`).
	 */
	entries: SessionEntry[];
	leafId: string | null;
	/** Older entries of the window remain, so another `before: entries[0].id` page follows. */
	hasMore: boolean;
	/**
	 * Entries the `since` window holds, whatever `before` trimmed for this page: a
	 * backward walk sees the same total on every page, so it can size its work
	 * before it reaches the oldest entry.
	 */
	totalEntries: number;
	/** The newest entry alone exceeds the byte budget: it is returned anyway, alone in its page. */
	entryExceedsBudget?: true;
}

/**
 * Page append-history from the newest entry backward, under a byte budget rather
 * than a frame one, for a caller that cannot hold the whole history at once.
 *
 * Paging is opt-in: only a call naming `limit` or `before` is paged. A call with
 * neither returns its whole window, because `since`-only callers (the browser
 * panel's forward walk) must keep receiving every entry — withholding the rest
 * behind a `hasMore` they do not read would drop entries silently.
 *
 * `since` is applied first through {@link selectRpcEntries}, so its window and
 * its unknown-cursor failure stay what an unpaged call gets; `before` then trims
 * that window to the entries older than a durable id, and `totalEntries` still
 * reports the untrimmed window. The page is the newest
 * entries of the window that fit `MAX_RPC_ENTRIES_PAGE_BYTES`, still in append
 * order. The newest entry is admitted even when it alone busts the budget — the
 * page never drops an entry, it flags it in `entryExceedsBudget`.
 *
 * Entries are durable and append-only, so unlike the in-memory message pages
 * this walk needs no snapshot binding and never refuses a busy session.
 */
export function pageRpcEntries(
	entries: readonly SessionEntry[],
	leafId: string | null,
	options: RpcEntriesPageOptions = {},
): RpcEntriesPage {
	const paged = options.limit !== undefined || options.before !== undefined;
	let limit = DEFAULT_RPC_ENTRIES_PAGE_LIMIT;
	if (options.limit !== undefined) {
		limit = options.limit;
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_RPC_ENTRIES_PAGE_LIMIT)
			throw new RpcEntriesPageError(
				`RPC entries page limit must be between 1 and ${MAX_RPC_ENTRIES_PAGE_LIMIT}`,
				"invalid_limit",
			);
	}

	let window: SessionEntry[];
	try {
		window = selectRpcEntries(entries, leafId, options.since).entries;
	} catch (err) {
		throw new RpcEntriesPageError(err instanceof Error ? err.message : String(err), "unknown_since");
	}
	const totalEntries = window.length;
	if (options.before !== undefined) {
		const index = window.findIndex(entry => entry.id === options.before);
		if (index === -1) throw new RpcEntriesPageError(`Unknown entries cursor: ${options.before}`, "unknown_before");
		window = window.slice(0, index);
	}

	const page: SessionEntry[] = [];
	let pageBytes = 2; // the enclosing array's brackets
	let entryExceedsBudget = false;
	if (paged) {
		for (let back = 1; back <= window.length && page.length < limit; back++) {
			const entry = window[window.length - back];
			const entryBytes = Buffer.byteLength(stringifyJsonLine(entry), "utf8") + (page.length === 0 ? 0 : 1);
			if (pageBytes + entryBytes > MAX_RPC_ENTRIES_PAGE_BYTES) {
				if (page.length > 0) break;
				entryExceedsBudget = true;
			}
			page.push(entry);
			pageBytes += entryBytes;
		}
		page.reverse();
	} else {
		page.push(...window);
	}

	return {
		entries: page,
		leafId,
		hasMore: page.length < window.length,
		totalEntries,
		...(entryExceedsBudget ? { entryExceedsBudget: true as const } : {}),
	};
}
