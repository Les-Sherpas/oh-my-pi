import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { RpcOwnerReview } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-owner-review";
import type {
	OwnerReviewParams,
	OwnerReviewReceiptEvent,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/wire/rpc-wire.generated";
import { assistantMessage } from "./helpers/agent-session-setup";

const PATCH = "diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-return false;\n+return true;\n";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const request = (): OwnerReviewParams => ({
	runId: Bun.randomUUIDv7(),
	repository: "Example/Project",
	pullRequest: 24,
	head: HEAD,
	mergeBase: BASE,
	method: "omp-review",
});
const submitted = (args: Record<string, unknown>) =>
	assistantMessage([{ type: "toolCall", id: "result", name: "submit_review", arguments: args }], {
		stopReason: "toolUse",
	});
const clean = () => submitted({ complete: true, findings: [] });

type Runtime = ConstructorParameters<typeof RpcOwnerReview>[0];

function reviewHost(overrides: Partial<Runtime> = {}) {
	const events: OwnerReviewReceiptEvent[] = [];
	const session = { sessionId: Bun.randomUUIDv7(), cwd: "/workspace" };
	const review = new RpcOwnerReview({
		currentSession: () => session,
		resolveRevision: async () => ({ head: HEAD, base: BASE }),
		loadPatch: async () => PATCH,
		prepareDelegate: async () => ({ eligiblePaths: ["app.ts"], excluded: [], rules: [] }),
		analyze: async () => clean(),
		emit: receipt => events.push(receipt),
		...overrides,
	});
	return { review, events, session };
}

describe("owner review receipts", () => {
	test("publishes only after structured completion and makes the same immutable verdict available for lookup", async () => {
		const analysis = Promise.withResolvers<AssistantMessage>();
		const { review, events, session } = reviewHost({ analyze: () => analysis.promise });
		const args = request();
		const completion = review.start(args);
		expect(review.lookup(args.runId)).toBeNull();
		expect(events).toEqual([]);
		analysis.resolve(submitted({ complete: true, findings: [{ path: "app.ts", line: 1, detail: "Regression" }] }));
		await completion;
		const receipt = review.lookup(args.runId);
		expect(receipt).toMatchObject({
			type: "owner_review_receipt",
			version: 1,
			runId: args.runId,
			sessionId: session.sessionId,
			repository: "example/project",
			pullRequest: 24,
			head: HEAD,
			mergeBase: BASE,
			method: "omp-review",
			verdict: "findings",
			openFindings: 1,
		});
		expect(JSON.stringify(receipt)).not.toContain("Regression");
		expect(review.lookup(args.runId)).toEqual(receipt);
		expect(events).toEqual([receipt!]);
		expect(() => review.start(args)).toThrow("already used");
	});

	test.each([
		["unstructured text", () => assistantMessage('{"complete":true,"findings":[]}')],
		["incomplete coverage", () => submitted({ complete: false, findings: [] })],
		["missing findings field", () => submitted({ complete: true })],
		[
			"finding outside the patch",
			() => submitted({ complete: true, findings: [{ path: "other.ts", line: 1, detail: "Regression" }] }),
		],
		["truncated completion", () => ({ ...clean(), stopReason: "length" as const })],
		[
			"model failure",
			() => {
				throw new Error("Review provider failed");
			},
		],
	] as const)("keeps %s out of the receipt cache", async (_label, result) => {
		const { review, events } = reviewHost({ analyze: async () => result() });
		const args = request();
		await expect(review.start(args)).rejects.toThrow();
		expect(review.lookup(args.runId)).toBeNull();
		expect(events).toEqual([]);
	});

	test.each(["head", "base"] as const)("discards a completed analysis if the PR %s moved", async field => {
		let ref = { head: HEAD, base: BASE };
		const { review, events } = reviewHost({
			resolveRevision: async () => ref,
			analyze: async () => {
				ref = { ...ref, [field]: "c".repeat(40) };
				return clean();
			},
		});
		const args = request();
		await expect(review.start(args)).rejects.toThrow("revisions changed during review");
		expect(events).toEqual([]);
		expect(review.lookup(args.runId)).toBeNull();
	});

	test.each(["cancel", "reset", "supersede"] as const)("a late result cannot emit after %s", async action => {
		const entered = Promise.withResolvers<void>();
		const late = Promise.withResolvers<AssistantMessage>();
		const args = request();
		const { review, events } = reviewHost({
			analyze: async ({ runId }) => {
				if (runId !== args.runId) return clean();
				entered.resolve();
				return late.promise;
			},
		});
		const completion = review.start(args);
		await entered.promise;
		const newer = action === "supersede" ? request() : undefined;
		if (newer) await review.start(newer);
		else if (action === "cancel") review.cancel();
		else review.reset();
		late.resolve(clean());
		await expect(completion).rejects.toThrow();
		expect(review.lookup(args.runId)).toBeNull();
		expect(events.map(event => [event.runId, event.verdict])).toEqual(newer ? [[newer.runId, "clean"]] : []);
	});

	test("a context reset and a newer run retire an already completed receipt", async () => {
		const { review } = reviewHost();
		const first = request();
		await review.start(first);
		expect(review.lookup(first.runId)?.verdict).toBe("clean");
		const second = request();
		const next = review.start(second);
		expect(review.lookup(first.runId)).toBeNull();
		await next;
		review.reset();
		expect(review.lookup(second.runId)).toBeNull();
	});

	test("rejects invalid PR bindings and binary patches without presenting a verdict", async () => {
		const { review, events } = reviewHost({
			loadPatch: async () => "diff --git a/image b/image\nBinary files a/image and b/image differ\n",
		});
		const args = request();
		expect(() => review.start({ ...args, head: HEAD.slice(0, 7) })).toThrow("full head and merge-base SHAs");
		await expect(review.start(args)).rejects.toThrow("complete, nonempty text patch");
		expect(review.lookup(args.runId)).toBeNull();
		expect(events).toEqual([]);
	});

	test("OCR must cover the entire pinned patch even when delegate excludes a path", async () => {
		const other = PATCH.replaceAll("app.ts", "excluded.ts");
		const args = { ...request(), method: "ocr-delegate" as const };
		const { review, events } = reviewHost({
			loadPatch: async () => PATCH + other,
			prepareDelegate: async () => ({
				eligiblePaths: ["app.ts"],
				excluded: [{ path: "excluded.ts", reason: "project exclusion" }],
				rules: [{ paths: ["app.ts"], content: "Advisory" }],
			}),
			analyze: async () => submitted({ complete: true, findings: [], reviewedPaths: ["app.ts"] }),
		});
		await expect(review.start(args)).rejects.toThrow("did not cover the full pinned patch");
		expect(review.lookup(args.runId)).toBeNull();
		expect(events).toEqual([]);
	});

	test("OCR preview/rules without analysis cannot produce a receipt, but full coverage can", async () => {
		const analysisEntered = Promise.withResolvers<void>();
		const analysis = Promise.withResolvers<AssistantMessage>();
		const { review, events } = reviewHost({
			analyze: () => {
				analysisEntered.resolve();
				return analysis.promise;
			},
		});
		const args = { ...request(), method: "ocr-delegate" as const };
		const completion = review.start(args);
		await analysisEntered.promise;
		expect(review.lookup(args.runId)).toBeNull();
		expect(events).toEqual([]);
		analysis.resolve(submitted({ complete: true, findings: [], reviewedPaths: ["app.ts"] }));
		await completion;
		expect(review.lookup(args.runId)).toMatchObject({ method: "ocr-delegate", verdict: "clean", openFindings: 0 });
		expect(events).toEqual([review.lookup(args.runId)!]);
	});
});
