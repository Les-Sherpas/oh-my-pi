import { instrumentedCompleteSimple } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, Tool } from "@oh-my-pi/pi-ai";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { requireSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import reviewPrompt from "../../prompts/owner-review.md" with { type: "text" };
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { AgentSession } from "../../session/agent-session";
import { journalCompletion } from "../../session/model-usage-journal";
import { assertSessionIdFormat } from "../../session/session-listing";
import { toReasoningEffort } from "../../thinking/levels";
import { cfgProvidersMaxInFlightRequests, validateProviderMaxInFlightRequests } from "../../session/settings";
import { parseGitDiffSectionPaths, splitPatchSections } from "../../utils/git-diff-paths";
import { github } from "../../utils/github";
import { prepareOcrDelegateReview, type OcrDelegateReview } from "./owner-review-ocr";
import type { OwnerReviewParams, OwnerReviewReceiptEvent } from "./wire/rpc-wire.generated";

export const OWNER_REVIEW_RECEIPT_VERSION = 1;
const REPOSITORY = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const SHA = /^[a-f\d]{40}$/;
const TIMEOUT_MS = 5 * 60 * 1000;
const MAX_PATCH_BYTES = 192 * 1024;
const COMPARE_FILES = "{mergeBase: .merge_base_commit.sha, paths: [.files[].filename]}";
const SUBMIT = "submit_review";
const findingsSchema = type({ path: "string > 0", line: "number.integer > 0", detail: "string > 0" });
const resultFields = { complete: "boolean", findings: findingsSchema.array() } as const;
const resultSchema = type(resultFields);
const ocrResultSchema = type({ ...resultFields, reviewedPaths: "string[]" });

export interface OwnerReviewTarget {
	repository: string;
	pullRequest: number;
	head: string;
	mergeBase: string;
}

interface ReviewAnalysis {
	runId: string;
	patch: string;
	delegate?: OcrDelegateReview;
}

interface PrRevision {
	base: string;
	head: string;
	changedFiles: number;
}

interface ReviewSession {
	sessionId: string;
	cwd: string;
}

interface OwnerReviewRuntime {
	currentSession(): ReviewSession;
	resolveRevision(cwd: string, target: OwnerReviewTarget, signal: AbortSignal): Promise<PrRevision>;
	comparePaths(
		cwd: string,
		target: OwnerReviewTarget,
		revision: PrRevision,
		signal: AbortSignal,
	): Promise<ReadonlySet<string>>;
	loadPatch(cwd: string, target: OwnerReviewTarget, base: string, signal: AbortSignal): Promise<string>;
	prepareDelegate: typeof prepareOcrDelegateReview;
	analyze(input: ReviewAnalysis, signal: AbortSignal): Promise<AssistantMessage>;
	emit(receipt: OwnerReviewReceiptEvent): void;
}

function parseRequest(request: OwnerReviewParams): OwnerReviewTarget {
	if (request.method !== "omp-review" && request.method !== "ocr-delegate") {
		throw new Error("Unsupported owner review method.");
	}
	assertSessionIdFormat(request.runId);
	const { repository, pullRequest, head, mergeBase } = request;
	if (
		typeof repository !== "string" ||
		!REPOSITORY.test(repository) ||
		!Number.isSafeInteger(pullRequest) ||
		pullRequest < 1 ||
		typeof head !== "string" ||
		!SHA.test(head) ||
		typeof mergeBase !== "string" ||
		!SHA.test(mergeBase)
	) {
		throw new Error("Owner review requires a GitHub owner/repo, PR number, and full head and merge-base SHAs.");
	}
	return { repository: repository.toLowerCase(), pullRequest, head, mergeBase };
}

function parseOcrResult(data: unknown, files: ReadonlySet<string>) {
	const result = ocrResultSchema(data);
	if (!(result instanceof type.errors)) {
		const reviewed = result.reviewedPaths;
		if (
			reviewed.length !== files.size ||
			new Set(reviewed).size !== files.size ||
			reviewed.some(path => !files.has(path))
		) {
			throw new Error("OCR delegate analysis did not cover the full pinned patch.");
		}
	}
	return result;
}

function countFindings(message: AssistantMessage, files: ReadonlySet<string>, requireCoverage: boolean): number {
	const calls = message.content.filter(block => block.type === "toolCall");
	const call = calls[0];
	if (
		message.providerIncomplete ||
		(message.stopReason !== "toolUse" && message.stopReason !== "stop") ||
		calls.length !== 1 ||
		call?.name !== SUBMIT
	) {
		throw new Error("Reviewer did not submit a complete structured result.");
	}
	const result = requireCoverage ? parseOcrResult(call.arguments, files) : resultSchema(call.arguments);
	if (
		result instanceof type.errors ||
		!result.complete ||
		result.findings.some(finding => !files.has(finding.path) || !finding.detail.trim())
	) {
		throw new Error("Reviewer did not submit a complete structured result for this patch.");
	}
	return result.findings.length;
}

/** Match every patch section to the independently pinned file manifest, then keep the selected text. */
function selectReviewPatch(patch: string, paths: ReadonlySet<string>, selected: ReadonlySet<string>): string {
	if (!patch.startsWith("diff --git ") || Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
		throw new Error("Owner review requires a complete, nonempty patch within the size limit.");
	}
	const remaining = new Set(paths);
	const filtered: string[] | undefined = selected.size < paths.size ? [] : undefined;
	for (const section of splitPatchSections(patch)) {
		const { oldPath, newPath } = parseGitDiffSectionPaths(section);
		const path = newPath ?? oldPath;
		if (path === undefined || !remaining.delete(path)) {
			throw new Error("Owner review patch does not match the pinned GitHub file list.");
		}
		if (!selected.has(path)) continue;
		if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(section)) {
			throw new Error("Owner review requires a complete text patch for every selected file.");
		}
		filtered?.push(section);
	}
	if (remaining.size !== 0) throw new Error("Owner review patch omits files from the pinned GitHub file list.");
	return filtered ? filtered.join("") : patch;
}

/** Only native RPC admission can start a run; receipt state is neither transcript-backed nor replayed. */
export class RpcOwnerReview {
	readonly #usedIds = new Set<string>();
	#active?: AbortController;
	#receipt?: Readonly<OwnerReviewReceiptEvent>;

	constructor(private readonly runtime: OwnerReviewRuntime) {}

	start(request: OwnerReviewParams): Promise<void> {
		const target = parseRequest(request);
		const { runId, method } = request;
		if (this.#usedIds.has(runId)) throw new Error("Owner review run ID was already used on this RPC connection.");
		this.#usedIds.add(runId);
		this.reset();
		const controller = new AbortController();
		this.#active = controller;
		return this.#run(target, runId, method, controller)
			.catch(error => {
				controller.signal.throwIfAborted();
				throw error;
			})
			.finally(() => {
				if (this.#active === controller) this.#active = undefined;
			});
	}

	lookup(runId: string): Readonly<OwnerReviewReceiptEvent> | null {
		const receipt = this.#receipt;
		return receipt?.runId === runId && receipt.sessionId === this.runtime.currentSession().sessionId ? receipt : null;
	}

	cancel(): void {
		this.#active?.abort();
		this.#active = undefined;
	}

	reset(): void {
		this.cancel();
		this.#receipt = undefined;
	}

	async #run(
		target: OwnerReviewTarget,
		runId: string,
		method: OwnerReviewReceiptEvent["method"],
		controller: AbortController,
	): Promise<void> {
		const startedAt = new Date().toISOString();
		const { sessionId, cwd } = this.runtime.currentSession();
		assertSessionIdFormat(sessionId);
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
		const checkCurrent = () => {
			signal.throwIfAborted();
			const current = this.runtime.currentSession();
			if (current.sessionId !== sessionId || current.cwd !== cwd) throw new Error("Owner review session changed.");
		};
		const revision = await this.runtime.resolveRevision(cwd, target, signal);
		checkCurrent();
		if (revision.head !== target.head) throw new Error("Pull request head changed before review.");
		const paths = await this.runtime.comparePaths(cwd, target, revision, signal);
		checkCurrent();
		const delegate =
			method === "ocr-delegate"
				? await this.runtime.prepareDelegate(cwd, target.head, target.mergeBase, paths, signal)
				: undefined;
		checkCurrent();
		if (delegate?.eligiblePaths.length === 0) throw new Error("OCR delegate selected no files for review.");
		if (delegate?.excluded.some(file => file.reason === "secret_exclude")) {
			throw new Error("OCR delegate excluded protected material; no review patch was loaded.");
		}
		// These exclusions can come from the mutable checkout. Do not let them reduce the pinned review.
		if (delegate?.excluded.some(file => file.reason === "user_exclude" || file.reason === "gitignore")) {
			throw new Error("OCR delegate exclusions depend on local policy; no review patch was loaded.");
		}
		const selectedPaths = delegate ? new Set(delegate.eligiblePaths) : paths;
		const rawPatch = await this.runtime.loadPatch(cwd, target, revision.base, signal);
		checkCurrent();
		const patch = selectReviewPatch(rawPatch, paths, selectedPaths);
		const result = await this.runtime.analyze({ runId, patch, delegate }, signal);
		checkCurrent();
		const openFindings = countFindings(result, selectedPaths, delegate !== undefined);
		const latest = await this.runtime.resolveRevision(cwd, target, signal);
		checkCurrent();
		if (
			latest.head !== target.head ||
			latest.base !== revision.base ||
			latest.changedFiles !== revision.changedFiles
		) {
			throw new Error("Pull request revisions changed during review.");
		}
		const receipt: OwnerReviewReceiptEvent = {
			type: "owner_review_receipt",
			version: OWNER_REVIEW_RECEIPT_VERSION,
			...target,
			runId,
			sessionId,
			method,
			startedAt,
			completedAt: new Date().toISOString(),
			verdict: openFindings === 0 ? "clean" : "findings",
			openFindings,
			summary: openFindings === 0 ? "No open findings." : `${openFindings} open finding(s).`,
		};
		this.#receipt = Object.freeze(receipt);
		this.runtime.emit(receipt);
	}
}

async function resolveRevision(cwd: string, target: OwnerReviewTarget, signal: AbortSignal): Promise<PrRevision> {
	const pr = await github.json<unknown>(
		cwd,
		["api", "--hostname", "github.com", `/repos/${target.repository}/pulls/${target.pullRequest}`],
		signal,
		{ repoProvided: true },
	);
	if (
		!isRecord(pr) ||
		pr.state !== "open" ||
		pr.number !== target.pullRequest ||
		typeof pr.changed_files !== "number" ||
		!Number.isSafeInteger(pr.changed_files) ||
		pr.changed_files < 1 ||
		!isRecord(pr.head) ||
		typeof pr.head.sha !== "string" ||
		!SHA.test(pr.head.sha) ||
		!isRecord(pr.base) ||
		typeof pr.base.sha !== "string" ||
		!SHA.test(pr.base.sha) ||
		!isRecord(pr.base.repo) ||
		typeof pr.base.repo.full_name !== "string" ||
		pr.base.repo.full_name.toLowerCase() !== target.repository
	) {
		throw new Error("GitHub did not return the requested open pull request and full revisions.");
	}
	return { head: pr.head.sha, base: pr.base.sha, changedFiles: pr.changed_files };
}

function compareArgs(target: OwnerReviewTarget, base: string): string[] {
	return ["api", "--hostname", "github.com", `/repos/${target.repository}/compare/${base}...${target.head}`];
}

async function comparePaths(
	cwd: string,
	target: OwnerReviewTarget,
	revision: PrRevision,
	signal: AbortSignal,
): Promise<ReadonlySet<string>> {
	// Server comparison of immutable objects. Never substitute a worktree's object lookup or mutable PR diff.
	const comparison = await github.json<unknown>(
		cwd,
		[...compareArgs(target, revision.base), "--jq", COMPARE_FILES],
		signal,
		{ repoProvided: true },
	);
	if (!isRecord(comparison) || comparison.mergeBase !== target.mergeBase) {
		throw new Error("The requested merge base does not match the PR revisions.");
	}
	if (!Array.isArray(comparison.paths) || comparison.paths.length !== revision.changedFiles) {
		throw new Error("GitHub did not return the full pinned file list.");
	}
	const paths = new Set<string>();
	for (const item of comparison.paths) {
		if (typeof item !== "string" || !item || paths.has(item)) throw new Error("Invalid pinned GitHub file list.");
		paths.add(item);
	}
	return paths;
}

function loadPatch(cwd: string, target: OwnerReviewTarget, base: string, signal: AbortSignal): Promise<string> {
	return github.text(cwd, [...compareArgs(target, base), "--header", "Accept: application/vnd.github.diff"], signal, {
		repoProvided: true,
		trimOutput: false,
	});
}

async function analyzePatch(
	session: AgentSession,
	model: Model,
	{ runId, patch, delegate }: ReviewAnalysis,
	signal: AbortSignal,
): Promise<AssistantMessage> {
	const maxReplyTokens = delegate ? 16384 : 8192;
	const maxTokens = Math.min(maxReplyTokens, model.maxTokens ?? maxReplyTokens);
	const manifest = delegate && JSON.stringify({ eligiblePaths: delegate.eligiblePaths, rules: delegate.rules });
	// Budget conservatively by bytes. Refuse rather than truncate or compact this input.
	const inputBytes = Buffer.byteLength(patch) + (manifest === undefined ? 0 : Buffer.byteLength(manifest));
	if (model.contextWindow === null || inputBytes + maxTokens + 2048 > model.contextWindow) {
		throw new Error("The full review patch does not fit the active model's context window.");
	}
	const reasoning = delegate ? requireOcrReviewModel(model) : toReasoningEffort(session.thinkingLevel);
	const tool: Tool = {
		name: SUBMIT,
		description: "Return completion and actionable findings for the full patch.",
		parameters: delegate ? ocrResultSchema : resultSchema,
	};
	const costGate = session.costGate;
	costGate.admit();
	const journal = journalCompletion(session.sessionManager, { purpose: "owner-review", usageOnly: true });
	const requestSession = `${session.sessionId}:owner-review:${runId}`;
	try {
		return await instrumentedCompleteSimple(
			model,
			obfuscateProviderContext(session.obfuscator, {
				systemPrompt: [reviewPrompt],
				messages: [
					{
						role: "user",
						content:
							manifest === undefined
								? patch
								: [
										{ type: "text", text: manifest },
										{ type: "text", text: patch },
									],
						timestamp: Date.now(),
					},
				],
				tools: [tool],
			}),
			{
				// This request certifies its frozen input. Do not apply session hooks that can replace the payload.
				signal,
				sessionId: requestSession,
				apiKey: session.modelRegistry.resolver(model, session.sessionId),
				maxTokens,
				maxInFlightRequests: validateProviderMaxInFlightRequests(
					cfgProvidersMaxInFlightRequests.get(session.settings),
				),
				reasoning,
				toolChoice: { type: "tool", name: SUBMIT },
				onAttempt: message => {
					costGate.record(message.usage.cost.total);
					journal?.(message);
				},
			},
			{ oneshotKind: "owner_review", telemetry: undefined },
		);
	} finally {
		session.releaseSideSession(requestSession);
	}
}

function requireOcrReviewModel(model: Model): Effort {
	const selectors = roleDefaultModels()["ocr-delegate"];
	if (!selectors?.includes(`${model.provider}/${model.id}`)) {
		throw new Error("OCR delegate requires the pinned SOL model on the managed session.");
	}
	return requireSupportedEffort(model, Effort.High);
}

export function createRpcOwnerReview(session: AgentSession, emit: OwnerReviewRuntime["emit"]): RpcOwnerReview {
	return new RpcOwnerReview({
		currentSession: () => ({
			sessionId: session.sessionManager.getSessionId(),
			cwd: session.sessionManager.getCwd(),
		}),
		resolveRevision,
		comparePaths,
		loadPatch,
		prepareDelegate: prepareOcrDelegateReview,
		analyze: (input, signal) => {
			const model = session.model;
			if (!model) throw new Error("Owner review requires an active model.");
			return analyzePatch(session, model, input, signal);
		},
		emit,
	});
}
