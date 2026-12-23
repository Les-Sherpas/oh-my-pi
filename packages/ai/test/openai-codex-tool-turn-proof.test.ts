import { describe, expect, it } from "bun:test";
import type { ToolCall } from "../src/types";
import { CodexToolTurnProof } from "../src/providers/openai-codex/tool-turn-proof";

type Frame = Record<string, unknown>;

const item = {
	type: "function_call",
	id: "fc_limits",
	call_id: "call_limits",
	name: "check_limits",
	status: "completed",
	arguments: '{"path":"limits.ts"}',
};
const created = { type: "response.created", response: { id: "resp_limits" } };
const added = {
	type: "response.output_item.added",
	output_index: 0,
	item: { ...item, status: "in_progress", arguments: "" },
};
const itemDone = { type: "response.output_item.done", output_index: 0, item };
const argumentsDone = {
	type: "response.function_call_arguments.done",
	item_id: item.id,
	output_index: 0,
	name: item.name,
	arguments: item.arguments,
};
const response = { id: "resp_limits", status: "completed" };
const completed = { type: "response.completed", response: { ...response, output: [item] } };

function observe(...events: Frame[]): CodexToolTurnProof {
	const proof = new CodexToolTurnProof([item.name]);
	for (const event of events) proof.observe(event);
	return proof;
}

const expectedCall: ToolCall = {
	type: "toolCall",
	id: "call_limits|fc_limits",
	name: "check_limits",
	arguments: { path: "limits.ts" },
};

describe("CodexToolTurnProof", () => {
	it("certifies final item arguments only after the matching response completes", () => {
		const proof = observe(created, added, itemDone);
		expect(proof.certifiedCall).toBeUndefined();
		proof.observe(completed);
		expect(proof.certifiedCall).toEqual(expectedCall);
	});

	it("does not depend on deltas, indices, corroborating arguments, or terminal output", () => {
		const proof = observe(
			created,
			{ type: added.type, item: added.item },
			{ type: "response.function_call_arguments.delta", item_id: item.id, delta: "{" },
			{ type: itemDone.type, item },
			{ type: completed.type, response },
		);
		expect(proof.certifiedCall).toEqual(expectedCall);
	});

	it("allows text and reasoning alongside a single consistent completed function", () => {
		const text = { type: "message", id: "msg_limits" };
		const reasoning = { type: "reasoning", id: "rs_limits" };
		const proof = observe(
			created,
			{ type: added.type, item: reasoning, output_index: 0 },
			{ type: itemDone.type, item: reasoning, output_index: 0 },
			{ ...added, output_index: 1 },
			{ ...argumentsDone, output_index: 1 },
			{ ...itemDone, output_index: 1 },
			{ type: added.type, item: text, output_index: 2 },
			{ type: itemDone.type, item: text, output_index: 2 },
			{ ...completed, response: { ...response, output: [reasoning, item, text] } },
		);
		expect(proof.certifiedCall).toEqual(expectedCall);
	});

	it.each(["", " ", "{", "[]", "null", '"limits.ts"', "true"])(
		"does not replace invalid authoritative arguments %p with corroboration",
		argumentsText => {
			const invalidDone = { ...itemDone, item: { ...item, arguments: argumentsText } };
			const terminal = { ...completed, response: { ...response, output: [invalidDone.item] } };
			expect(observe(created, added, argumentsDone, invalidDone, terminal).certifiedCall).toBeUndefined();
			// With no corroboration the malformed/non-object string still cannot certify a call.
			expect(observe(created, added, invalidDone, terminal).certifiedCall).toBeUndefined();
		},
	);

	it.each<[string, Frame]>([
		["item id", { ...argumentsDone, item_id: "fc_other" }],
		["missing item id", { ...argumentsDone, item_id: undefined }],
		["call id", { ...argumentsDone, call_id: "call_other" }],
		["name", { ...argumentsDone, name: "other" }],
		["index", { ...argumentsDone, output_index: 1 }],
		["arguments", { ...argumentsDone, arguments: '{"path":"other.ts"}' }],
	])("rejects corroboration with contradictory or ambiguous %s", (_label, corroboration) => {
		expect(observe(created, added, itemDone, corroboration, completed).certifiedCall).toBeUndefined();
	});

	it("does not use argument-done or the terminal manifest in place of output-item-done", () => {
		expect(observe(created, added, argumentsDone, completed).certifiedCall).toBeUndefined();
	});

	it.each<[string, Frame]>([
		["item id", { ...itemDone, item: { ...item, id: "fc_other" } }],
		["call id", { ...itemDone, item: { ...item, call_id: "call_other" } }],
		["name", { ...itemDone, item: { ...item, name: "other" } }],
		["index", { ...itemDone, output_index: 1 }],
		["namespace", { ...itemDone, item: { ...item, namespace: "other" } }],
		["item status", { ...itemDone, item: { ...item, status: "incomplete" } }],
		["response id", { ...itemDone, response_id: "resp_other" }],
	])("rejects final item evidence with the wrong %s", (_label, differentDone) => {
		expect(observe(created, added, differentDone, completed).certifiedCall).toBeUndefined();
	});

	it.each<[string, Frame]>([
		["duplicate", added],
		["second function", { ...added, item: { ...added.item, id: "fc_other", call_id: "call_other" } }],
		["other tool type", { ...added, item: { ...added.item, type: "custom_tool_call" } }],
		["duplicate completion", itemDone],
	])("rejects a %s output item", (_label, moreOutput) => {
		expect(observe(created, added, itemDone, moreOutput, completed).certifiedCall).toBeUndefined();
	});

	it.each<[string, readonly Frame[]]>([
		["missing", []],
		["blank", [{ ...created, response: { id: " " } }]],
		["duplicate", [created, created]],
	])("requires one explicit created response id (%s)", (_label, start) => {
		expect(observe(...start, added, itemDone, completed).certifiedCall).toBeUndefined();
	});

	it("requires a function bound to an allowlisted name and a nonempty native item id", () => {
		const proof = new CodexToolTurnProof(["other"]);
		for (const frame of [created, added, itemDone, completed]) proof.observe(frame);
		expect(proof.certifiedCall).toBeUndefined();

		const idless = { ...item, id: "" };
		expect(
			observe(created, { ...added, item: idless }, { ...itemDone, item: idless }, { ...completed, response })
				.certifiedCall,
		).toBeUndefined();
	});

	it.each([
		{ type: "response.incomplete", response },
		{ type: "response.done", response },
		{ type: "response.failed", response },
		{ type: "response.unknown_terminal", response },
		{ type: "response.unknown_terminal" },
		{ type: "error" },
		{ ...completed, response: { ...response, id: "resp_other" } },
		{ ...completed, response: { id: response.id } },
		{ ...completed, response: { ...response, status: "incomplete" } },
	])("rejects the first invalid response terminal %p without rescue by a later one", terminal => {
		expect(observe(created, added, itemDone, terminal, completed).certifiedCall).toBeUndefined();
	});

	it.each<[string, unknown]>([
		["missing tool", []],
		["duplicate tool", [item, item]],
		["other tool", [item, { type: "custom_tool_call" }]],
		["different id", [{ ...item, id: "fc_other" }]],
		["different arguments", [{ ...item, arguments: '{"path":"other.ts"}' }]],
		["malformed manifest", null],
	])("rejects terminal output with %s", (_label, output) => {
		const terminal = { ...completed, response: { ...response, output } };
		expect(observe(created, added, itemDone, terminal).certifiedCall).toBeUndefined();
	});
});
