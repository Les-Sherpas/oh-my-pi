import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgComposerPredictions } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { RpcComposerPredictions } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-composer-prediction";
import type { RpcComposerPredictionFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentViewSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const MODEL = { id: "claude-sonnet-4-5", provider: "anthropic", api: "anthropic-messages" } as Model;

interface PendingTurn {
	options: EphemeralTurnOptions;
	resolve: (result: EphemeralTurnResult) => void;
	promise: Promise<EphemeralTurnResult>;
}

function userMessage(content: string): Message {
	return { role: "user", content, timestamp: 1 } as Message;
}

function harness(settings: Record<string, unknown> = {}, sessionManager = SessionManager.inMemory()) {
	const turns: PendingTurn[] = [];
	if (sessionManager.getEntries().length === 0) sessionManager.appendMessage(userMessage("fix the bug"));
	const messages: AgentMessage[] = [userMessage("fix the bug")];
	const state = { isRetrying: false, isStreaming: false };
	const session = {
		model: MODEL,
		thinkingLevel: undefined,
		sessionId: "provider-session",
		get isStreaming() {
			return state.isStreaming;
		},
		isCompacting: false,
		get isRetrying() {
			return state.isRetrying;
		},
		messages,
		settings: Settings.isolated({ "composer.predictions": true, ...settings }),
		sessionManager,
		ephemeralMaxTokensPreservesRequest: () => true,
		runEphemeralTurn(options: EphemeralTurnOptions): Promise<EphemeralTurnResult> {
			const { promise, resolve } = Promise.withResolvers<EphemeralTurnResult>();
			turns.push({ options, resolve, promise });
			return promise;
		},
	} as unknown as AgentSession & AgentViewSession;
	const frames: RpcComposerPredictionFrame[] = [];
	const predictions = new RpcComposerPredictions(session, frame => frames.push(frame));
	const settle = async (index: number, replyText: string) => {
		const turn = turns[index]!;
		const assistantMessage = createAssistantMessage(replyText);
		assistantMessage.api = MODEL.api;
		assistantMessage.provider = MODEL.provider;
		assistantMessage.model = MODEL.id;
		turn.options.onUsage?.(assistantMessage);
		turn.resolve({ replyText, assistantMessage, messages: [assistantMessage] });
		await turn.promise;
	};
	const turnEnd = (stopReason: "stop" | "error" | "aborted" = "stop"): AgentSessionEvent => {
		const assistant = createAssistantMessage("done");
		assistant.stopReason = stopReason;
		return { type: "agent_end", messages: [assistant] } as unknown as AgentSessionEvent;
	};
	/** The session as a host finds it on opening a chat: its last turn ended earlier with `stopReason`. */
	const finishedTurn = (stopReason: "stop" | "error" | "aborted" = "stop") => {
		const assistant = createAssistantMessage("done");
		assistant.stopReason = stopReason;
		messages.push(assistant);
		sessionManager.appendMessage(assistant);
	};
	return { predictions, frames, turns, settle, turnEnd, finishedTurn, state, session, sessionManager, messages };
}

describe("RpcComposerPredictions", () => {
	it("forwards the offer after a completed turn and retires it when the next turn starts", async () => {
		const { predictions, frames, turns, settle, turnEnd } = harness({ "composer.predictionAlternatives": true });
		expect(predictions.get()).toBeNull();

		predictions.observe(turnEnd());
		expect(turns).toHaveLength(1);
		await settle(0, "run the tests\nshow the diff");

		expect(frames).toEqual([{ type: "composer_prediction", choices: ["run the tests", "show the diff"] }]);
		expect(predictions.get()).toEqual(["run the tests", "show the diff"]);

		predictions.observe({ type: "agent_start" } as AgentSessionEvent);
		expect(frames.at(-1)).toEqual({ type: "composer_prediction", choices: null });
		expect(predictions.get()).toBeNull();
	});

	it("asks for nothing until the host first reads the offer", () => {
		const { predictions, turns, turnEnd } = harness();

		predictions.observe(turnEnd());

		expect(turns).toHaveLength(0);
	});

	it.each([
		["an aborted turn", "aborted", false],
		["a failed turn", "error", false],
		["a turn an auto-retry is about to restart", "stop", true],
	] as const)("requests nothing after %s", (_label, stopReason, retrying) => {
		const { predictions, turns, turnEnd, state } = harness();
		predictions.get();
		state.isRetrying = retrying;

		predictions.observe(turnEnd(stopReason));

		expect(turns).toHaveLength(0);
	});

	it("requests nothing while composer.predictions is off and retires an offer when it is turned off", async () => {
		const off = harness({ "composer.predictions": false });
		off.predictions.get();
		off.predictions.observe(off.turnEnd());
		expect(off.turns).toHaveLength(0);

		const { predictions, frames, turns, settle, turnEnd, session } = harness();
		predictions.get();
		predictions.observe(turnEnd());
		await settle(0, "ship it");
		expect(frames.at(-1)).toEqual({ type: "composer_prediction", choices: ["ship it"] });
		expect(turns).toHaveLength(1);

		cfgComposerPredictions.override(session.settings, false);
		await Bun.sleep(0);

		expect(frames.at(-1)).toEqual({ type: "composer_prediction", choices: null });
	});

	it("retires the offer around a session change and revives the journaled one for the conversation then open", async () => {
		const first = harness();
		first.predictions.get();
		first.predictions.observe(first.turnEnd());
		await first.settle(0, "ship it");
		first.predictions.beforeSessionChange();
		expect(first.frames.at(-1)).toEqual({ type: "composer_prediction", choices: null });

		first.predictions.afterSessionChange();
		expect(first.frames.at(-1)).toEqual({ type: "composer_prediction", choices: ["ship it"] });
		expect(first.turns).toHaveLength(1);

		// A fresh process resuming the same session file offers the journaled reply on its host's first read.
		const resumed = harness({}, first.sessionManager);
		expect(resumed.predictions.get()).toEqual(["ship it"]);
		expect(resumed.turns).toHaveLength(0);
	});

	it("journals what the host reports as shown and accepted against the offer's alternative", async () => {
		const { predictions, settle, turnEnd, sessionManager } = harness({ "composer.predictionAlternatives": true });
		const offered: Array<readonly string[]> = [];
		const accepted: number[] = [];
		sessionManager.recordPredictionOffers = (_leafId, choices) => {
			offered.push(choices);
			return choices.map((_, rank) => 100 + rank);
		};
		sessionManager.recordPredictionAcceptance = offerId => void accepted.push(offerId);
		predictions.get();
		predictions.observe(turnEnd());
		await settle(0, "run the tests\nship it");

		predictions.shown();
		predictions.accepted(1);

		expect(offered).toEqual([["run the tests", "ship it"]]);
		expect(accepted).toEqual([101]);
	});

	it("asks once for an offer when the host first reads an idle session whose turn completed earlier", async () => {
		const { predictions, frames, turns, settle, finishedTurn } = harness();
		finishedTurn();

		expect(predictions.get()).toBeNull();
		expect(turns).toHaveLength(1);
		await settle(0, "ship it");

		expect(frames).toEqual([{ type: "composer_prediction", choices: ["ship it"] }]);
		expect(predictions.get()).toEqual(["ship it"]);
		expect(turns).toHaveLength(1);
	});

	it("does not ask again for the same conversation point once a request was made, offered or not", async () => {
		const { predictions, turns, settle, finishedTurn, sessionManager } = harness();
		finishedTurn();
		predictions.get();
		await settle(0, "");

		expect(predictions.get()).toBeNull();
		expect(turns).toHaveLength(1);

		// A fresh process on the same session file finds the declined attempt journaled and bills nothing.
		const resumed = harness({}, sessionManager);
		resumed.messages.push(createAssistantMessage("done"));
		expect(resumed.predictions.get()).toBeNull();
		expect(resumed.turns).toHaveLength(0);
	});

	it("does not ask again on a read after the turn-end request", async () => {
		const { predictions, turns, settle, turnEnd, finishedTurn } = harness();
		predictions.get();
		finishedTurn();
		predictions.observe(turnEnd());
		predictions.get();
		expect(turns).toHaveLength(1);

		await settle(0, "");
		predictions.get();
		expect(turns).toHaveLength(1);
	});

	it.each([
		["a failed last turn", "error", "idle"],
		["an aborted last turn", "aborted", "idle"],
		["a running turn", "stop", "streaming"],
		["a pending auto-retry", "stop", "retrying"],
	] as const)("asks for nothing on a read during %s", (_label, stopReason, activity) => {
		const { predictions, turns, finishedTurn, state } = harness();
		finishedTurn(stopReason);
		state.isStreaming = activity === "streaming";
		state.isRetrying = activity === "retrying";

		expect(predictions.get()).toBeNull();
		expect(turns).toHaveLength(0);
	});

	it("asks for nothing on a read while composer.predictions is off", () => {
		const { predictions, turns, finishedTurn } = harness({ "composer.predictions": false });
		finishedTurn();

		predictions.get();

		expect(turns).toHaveLength(0);
	});
});
