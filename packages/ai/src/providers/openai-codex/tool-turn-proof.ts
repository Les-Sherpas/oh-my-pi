import { asRecord } from "@oh-my-pi/pi-utils";
import type { ToolCall } from "../../types";
import { encodeResponsesToolCallId } from "../openai-shared";

interface FunctionItem {
	id: string;
	callId: string;
	name: string;
	outputIndex?: number;
	finalArguments?: string;
	corroboratingArguments?: string;
}

function nonblank(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function matchesFunction(item: Record<string, unknown>, expected: FunctionItem): boolean {
	return (
		item.type === "function_call" &&
		item.namespace === undefined &&
		item.id === expected.id &&
		item.call_id === expected.callId &&
		item.name === expected.name
	);
}

function matchesTerminalOutput(output: unknown, expected: FunctionItem): boolean {
	if (output === undefined) return true;
	if (!Array.isArray(output)) return false;
	let found = false;
	for (const value of output) {
		const item = asRecord(value);
		if (!item) return false;
		if ((item.type === "message" || item.type === "reasoning") && item.id !== expected.id) continue;
		if (
			found ||
			!matchesFunction(item, expected) ||
			item.status !== "completed" ||
			item.arguments !== expected.finalArguments
		) {
			return false;
		}
		found = true;
	}
	return found;
}

/** Certifies at most one call from the normally dispatched native frames of one Codex attempt. */
export class CodexToolTurnProof {
	readonly #toolNames: ReadonlySet<string>;
	#responseId?: string;
	#item?: FunctionItem;
	#settled = false;
	#certifiedCall?: ToolCall;

	constructor(toolNames: readonly string[]) {
		this.#toolNames = new Set(toolNames);
	}

	get certifiedCall(): ToolCall | undefined {
		return this.#certifiedCall;
	}

	observe(event: Record<string, unknown>): void {
		if (this.#settled) return;
		const eventType = event.type;
		if (eventType === "response.created") {
			const id = asRecord(event.response)?.id;
			if (this.#responseId !== undefined || !nonblank(id)) return this.#settle();
			this.#responseId = id;
		}
		if (event.response_id !== undefined && event.response_id !== this.#responseId) return this.#settle();

		switch (eventType) {
			case "response.created":
			case "response.metadata":
			case "codex.response.metadata":
				return;
			case "response.in_progress":
			case "response.queued": {
				const id = asRecord(event.response)?.id;
				if (id !== undefined && id !== this.#responseId) this.#settle();
				return;
			}
			case "response.output_item.added":
			case "response.output_item.done":
				if (!this.#observeOutputItem(event, eventType === "response.output_item.added")) this.#settle();
				return;
			case "response.function_call_arguments.done":
				if (!this.#corroborate(event)) this.#settle();
				return;
			case "response.completed":
				this.#certifiedCall = this.#certify(asRecord(event.response));
				this.#settle();
				return;
			default:
				// Unknown response-level events (including terminal aliases) cannot be skipped
				// in search of a later successful terminal. Item/content deltas are not evidence.
				if (
					eventType === "error" ||
					event.response !== undefined ||
					(typeof eventType === "string" && /^response\.[^.]+$/.test(eventType))
				) {
					this.#settle();
				}
		}
	}

	#observeOutputItem(event: Record<string, unknown>, added: boolean): boolean {
		const item = asRecord(event.item);
		if (!item) return false;
		if (item.type === "message" || item.type === "reasoning") {
			return this.#item === undefined || this.#item.id !== item.id;
		}
		if (this.#responseId === undefined || item.type !== "function_call" || item.namespace !== undefined) return false;

		if (added) {
			if (
				this.#item ||
				!nonblank(item.id) ||
				!nonblank(item.call_id) ||
				!nonblank(item.name) ||
				!this.#toolNames.has(item.name)
			) {
				return false;
			}
			this.#item = { id: item.id, callId: item.call_id, name: item.name };
			return this.#matchIndex(event.output_index, this.#item);
		}

		const expected = this.#item;
		if (
			!expected ||
			expected.finalArguments !== undefined ||
			!matchesFunction(item, expected) ||
			item.status !== "completed" ||
			!nonblank(item.arguments) ||
			(expected.corroboratingArguments !== undefined && item.arguments !== expected.corroboratingArguments) ||
			!this.#matchIndex(event.output_index, expected)
		) {
			return false;
		}
		expected.finalArguments = item.arguments;
		return true;
	}

	#corroborate(event: Record<string, unknown>): boolean {
		const text = event.arguments;
		if (typeof text !== "string") return false;
		if (!nonblank(text)) return true;
		const item = this.#item;
		if (
			!item ||
			event.item_id !== item.id ||
			(event.call_id !== undefined && event.call_id !== item.callId) ||
			(event.name !== undefined && event.name !== item.name) ||
			event.namespace !== undefined ||
			!this.#matchIndex(event.output_index, item)
		) {
			return false;
		}
		const prior = item.finalArguments ?? item.corroboratingArguments;
		if (prior !== undefined) return prior === text;
		item.corroboratingArguments = text;
		return true;
	}

	#matchIndex(index: unknown, item: FunctionItem): boolean {
		if (index === undefined) return true;
		if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return false;
		if (item.outputIndex !== undefined) return index === item.outputIndex;
		item.outputIndex = index;
		return true;
	}

	#certify(response: Record<string, unknown> | null): ToolCall | undefined {
		const item = this.#item;
		if (
			!item ||
			item.finalArguments === undefined ||
			!response ||
			response.id !== this.#responseId ||
			response.status !== "completed" ||
			!matchesTerminalOutput(response.output, item)
		) {
			return undefined;
		}
		try {
			const args = asRecord(JSON.parse(item.finalArguments));
			if (args) {
				return {
					type: "toolCall",
					id: encodeResponsesToolCallId(item.callId, item.id),
					name: item.name,
					arguments: args,
				};
			}
		} catch {
			// Final arguments must be a complete JSON object, never repaired from stream data.
		}
		return undefined;
	}

	#settle(): void {
		this.#settled = true;
		this.#item = undefined;
		this.#responseId = undefined;
	}
}
