/**
 * Composer predictions for RPC hosts: the `get_composer_prediction`,
 * `composer_prediction_shown` and `composer_prediction_accepted` commands plus the
 * `composer_prediction` frame.
 *
 * Wraps the TUI's `ComposerPredictionController`, so the side turn, its prompt, the reply parsing, the journaled
 * offers and acceptances, the metrics and `restore()` are the same code. The host owns the draft, so omp
 * cannot see it: predictions are requested as for an empty composer and the host shows them under the TUI's rule
 * (over an empty draft or a prefix of the offered text; Tab/Right inserts; typing past the prefix hides).
 *
 * Each offer is one more billed request per completed turn, so a host is asked for none until its first
 * `get_composer_prediction`: hosts that never show offers (SDK scripts, other front ends) pay nothing. A read on an
 * idle session whose last turn completed, with no prediction journaled after it, bills one request for that
 * conversation point, so opening a chat that finished earlier still gets an offer.
 */
import { createRoot, effect, untrack } from "@oh-my-pi/pi-tui";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AgentSessionEvent } from "../../session/agent-session";
import type { AgentViewSession } from "../../session/agent-session-handle";
import { COMPOSER_PREDICTION_USAGE_PURPOSE } from "../../session/composer-prediction";
import { ComposerPredictionController, type PredictionContext } from "../controllers/composer-prediction-controller";
import { cfgComposerPredictionAlternatives, cfgComposerPredictions } from "../settings";
import type { RpcComposerPredictionFrame } from "./rpc-types";

export class RpcComposerPredictions {
	readonly #controller: ComposerPredictionController;
	readonly #session: AgentViewSession;
	readonly #output: (frame: RpcComposerPredictionFrame) => void;
	readonly #cleanups: Array<() => void> = [];
	/** What the host was last told, so a repaint of the same offer sends nothing. */
	#reported: readonly string[] | undefined;
	/** The host called `get_composer_prediction`: it renders offers. */
	#hostRenders = false;
	/** The conversation point a request was last started for, so re-reading it never bills twice. */
	#requestedAnchor: string | null | undefined;

	constructor(
		session: AgentViewSession,
		output: (frame: RpcComposerPredictionFrame) => void,
		options: ConstructorParameters<typeof ComposerPredictionController>[1] = {},
	) {
		this.#session = session;
		this.#output = output;
		const ctx: PredictionContext = {
			settings: session.settings,
			viewSession: session,
			focusedAgentId: undefined,
			composer: { text: () => "" },
		};
		this.#controller = new ComposerPredictionController(ctx, options);
		this.#cleanups.push(
			createRoot(dispose => {
				effect(() => {
					const choices = this.#controller.choices;
					untrack(() => this.#report(choices));
				});
				return dispose;
			}),
		);
		// As the TUI: turning predictions off retires the offer, and so does turning alternatives off under a list.
		this.#cleanups.push(
			cfgComposerPredictions.listen(session.settings, enabled => {
				if (!enabled) this.#controller.cancel();
			}),
			cfgComposerPredictionAlternatives.listen(session.settings, alternatives => {
				if (!alternatives && (this.#controller.choices?.length ?? 0) > 1) this.#controller.cancel();
			}),
		);
	}

	/**
	 * The offer for the conversation as it stands, most likely first; `null` when none is ready. The first call
	 * opts the host in and revives the offer journaled for the conversation already open; with none journaled, an
	 * idle session whose last turn completed is asked for one, once per leaf.
	 */
	get(): readonly string[] | null {
		if (!this.#hostRenders) {
			this.#hostRenders = true;
			this.#controller.restore();
		}
		const choices = this.#controller.choices;
		if (choices) return choices;
		const session = this.#session;
		if (!cfgComposerPredictions.get(session.settings)) return null;
		if (session.isStreaming || session.isCompacting || session.isRetrying) return null;
		if (!lastTurnCompleted(session.messages)) return null;
		const point = predictionPoint(session);
		if (point.attempted || point.anchor === this.#requestedAnchor) return null;
		this.#requestedAnchor = point.anchor;
		this.#controller.request();
		return null;
	}

	/** Feed every session event: a new turn or compaction retires the offer, a turn that completed asks for the next. */
	observe(event: AgentSessionEvent): void {
		if (event.type === "agent_start" || event.type === "auto_compaction_start") {
			this.#controller.cancel();
		} else if (event.type === "agent_end") {
			// An aborted or failed turn leaves nothing to reply to, and a pending auto-retry starts the turn over.
			if (!this.#hostRenders || this.#session.isRetrying) return;
			if (!lastTurnCompleted(event.messages)) return;
			this.#requestedAnchor = predictionPoint(this.#session).anchor;
			this.#controller.request();
		}
	}

	/** Before the session is replaced or navigated: its offer belongs to the conversation being left. */
	beforeSessionChange(): void {
		this.#controller.cancel();
	}

	/** After a session change landed (or ended without moving): offer the journaled reply of the conversation now open, never billing a request. */
	afterSessionChange(): void {
		if (this.#hostRenders) this.#controller.restore();
	}

	/** The host painted the offer. */
	shown(): void {
		this.#controller.shown();
	}

	/** The host inserted alternative `rank` into its draft. */
	accepted(rank: number): void {
		this.#controller.accepted(rank);
	}

	/** Before the process exits: abort an in-flight request and stop observing. */
	dispose(): void {
		this.#controller.cancel();
		for (const cleanup of this.#cleanups.splice(0)) cleanup();
	}

	#report(choices: readonly string[] | undefined): void {
		if (choices === this.#reported) return;
		this.#reported = choices;
		this.#output({ type: "composer_prediction", choices: choices ? [...choices] : null });
	}
}

/** The last assistant reply ended normally: an aborted or failed turn leaves nothing to reply to. */
function lastTurnCompleted(messages: readonly AgentMessage[]): boolean {
	const last = messages.findLast(message => message.role === "assistant");
	return last !== undefined && last.stopReason !== "error" && last.stopReason !== "aborted";
}

/**
 * The branch entry a prediction answers (the leaf, past the usage records predictions append, which advance the leaf)
 * and whether a prediction was already journaled for it: one that was not revived was declined or failed.
 */
function predictionPoint(session: AgentViewSession): { anchor: string | null; attempted: boolean } {
	const branch = session.sessionManager.getBranch();
	let attempted = false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index]!;
		if (entry.type !== "model_usage") return { anchor: entry.id, attempted };
		if (entry.purpose === COMPOSER_PREDICTION_USAGE_PURPOSE) attempted = true;
	}
	return { anchor: null, attempted };
}
