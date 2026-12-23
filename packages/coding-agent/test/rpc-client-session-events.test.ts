import { describe, expect, test } from "bun:test";
import { type RpcAgentProcess, RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type {
	OwnerReviewFailedEvent,
	OwnerReviewParams,
	OwnerReviewReceiptEvent,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/wire/rpc-wire.generated";

function fakeAgent() {
	const exited = Promise.withResolvers<number>();
	const encoder = new TextEncoder();
	let output!: ReadableStreamDefaultController<Uint8Array>;
	const requests: RpcCommand[] = [];
	const emit = (frame: unknown) => output.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
	const proc: RpcAgentProcess = {
		stdin: {
			write(data) {
				requests.push(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)));
			},
		},
		stdout: new ReadableStream<Uint8Array>({
			start(controller) {
				output = controller;
				controller.enqueue(encoder.encode('{"type":"ready"}\n'));
			},
		}),
		peekStderr: () => "",
		kill: () => exited.resolve(0),
		exited: exited.promise,
	};
	return {
		proc,
		emit,
		requests,
		reply(request: RpcCommand, data?: unknown) {
			emit({ type: "response", command: request.type, id: request.id, success: true, data });
		},
	};
}

describe("RpcClient session event filter", () => {
	test("forwards every wire session event type to onSessionEvent listeners", async () => {
		const agent = fakeAgent();
		const client = new RpcClient({ spawn: () => agent.proc });
		try {
			await client.start();
			const types: string[] = [];
			const drained = Promise.withResolvers<void>();
			client.onSessionEvent(event => {
				types.push(event.type);
				if (event.type === "queue_update") drained.resolve();
			});

			// The three event types the filter used to drop, followed by an
			// already-accepted type as an in-order drain barrier.
			agent.emit({ type: "config_warnings_changed" });
			agent.emit({ type: "advisor_cost_changed" });
			agent.emit({ type: "advisor_yielded" });
			agent.emit({ type: "queue_update", steering: [], followUp: [], liveSteered: 0 });
			await drained.promise;

			expect(types).toEqual(["config_warnings_changed", "advisor_cost_changed", "advisor_yielded", "queue_update"]);
		} finally {
			await client.stop();
		}
	});
});

test("RpcClient separates owner review admission, notifications, and receipt reads", async () => {
	const agent = fakeAgent();
	const client = new RpcClient({ spawn: () => agent.proc });
	try {
		await client.start();
		const notices: (OwnerReviewReceiptEvent | OwnerReviewFailedEvent)[] = [];
		const unsubscribe = client.onOwnerReview(frame => notices.push(frame));
		const params: OwnerReviewParams = {
			runId: "review-1",
			expiresAtMs: Date.now() + 60_000,
			repository: "example/project",
			pullRequest: 41,
			head: "a".repeat(40),
			mergeBase: "b".repeat(40),
			method: "omp-review",
		};
		const receipt: OwnerReviewReceiptEvent = {
			type: "owner_review_receipt",
			version: 1,
			runId: params.runId,
			sessionId: "session-1",
			repository: params.repository,
			pullRequest: params.pullRequest,
			head: params.head,
			mergeBase: params.mergeBase,
			method: params.method,
			startedAt: "2026-01-01T00:00:00Z",
			completedAt: "2026-01-01T00:00:01Z",
			verdict: "clean",
			openFindings: 0,
			summary: "No findings",
		};

		const admission = client.ownerReview(params);
		const [start] = agent.requests;
		expect(start).toEqual({ type: "owner_review", ...params, id: expect.any(String) });
		agent.reply(start, { runId: params.runId });
		expect(await admission).toEqual({ runId: params.runId });

		agent.emit({ type: "message_end", message: { role: "assistant", content: JSON.stringify(receipt) } });
		agent.emit(receipt);

		// The receipt-shaped notice is only a wakeup; the child must answer a separate request.
		async function readReceipt(runId: string, value: OwnerReviewReceiptEvent | null) {
			const lookup = client.takeOwnerReviewReceipt(runId);
			const request = agent.requests.at(-1)!;
			expect(request).toEqual({ type: "take_owner_review_receipt", runId, id: expect.any(String) });
			agent.reply(request, { receipt: value });
			expect(await lookup).toEqual({ receipt: value });
		}

		await readReceipt(params.runId, null);
		expect(notices).toEqual([receipt]);
		await readReceipt(params.runId, receipt);
		await readReceipt(params.runId, receipt);

		const cancelledRunId = "review-2";
		const cancelledAdmission = client.ownerReview({ ...params, runId: cancelledRunId });
		agent.reply(agent.requests.at(-1)!, { runId: cancelledRunId });
		await cancelledAdmission;

		const abort = client.abort();
		const abortRequest = agent.requests.at(-1)!;
		expect(abortRequest).toMatchObject({ type: "abort" });
		const cancelled: OwnerReviewFailedEvent = {
			type: "owner_review_failed",
			version: 1,
			runId: cancelledRunId,
			status: "cancelled",
		};
		agent.emit(cancelled);
		agent.reply(abortRequest);
		await abort;
		await readReceipt(cancelledRunId, null);
		expect(notices).toEqual([receipt, cancelled]);

		unsubscribe();
		agent.emit({ ...cancelled, status: "failed" });
		await readReceipt(cancelledRunId, null);
		expect(notices).toEqual([receipt, cancelled]);
	} finally {
		await client.stop();
	}
});
