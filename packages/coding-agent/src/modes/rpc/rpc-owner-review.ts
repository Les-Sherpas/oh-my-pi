import type { Message, Model, Tool, ToolCall } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { completeNativeCodexToolTurn } from "@oh-my-pi/pi-ai/stream";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveBundledModelSpec } from "@oh-my-pi/pi-catalog/models";
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex";
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import reviewPrompt from "../../prompts/owner-review.md" with { type: "text" };
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { AgentSession } from "../../session/agent-session";
import { journalCompletion } from "../../session/model-usage-journal";
import { assertSessionIdFormat } from "../../session/session-listing";
import { toReasoningEffort } from "../../thinking/levels";
import { cfgProvidersMaxInFlightRequests, validateProviderMaxInFlightRequests } from "../../session/settings";
import { decodeGitDiffPath, parseGitDiffSectionPaths, splitPatchSections } from "../../utils/git-diff-paths";
import { github } from "../../utils/github";
import { readOwnerReviewContext, readOwnerReviewContextTool } from "./owner-review-context";
import type { OwnerReviewParams, OwnerReviewReceiptEvent } from "./wire/rpc-wire.generated";

export const OWNER_REVIEW_RECEIPT_VERSION = 1;
const REPOSITORY = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const SHA = /^[a-f\d]{40}$/;
const TIMEOUT_MS = 5 * 60 * 1000;
const MAX_ADMISSION_WINDOW_MS = 5 * 60 * 1000;
const MAX_PATCH_BYTES = 192 * 1024;
const COMPARE_FILES =
	"{mergeBase: .merge_base_commit.sha, files: [.files[] | {path: .filename, status, previous: .previous_filename, added: .additions, removed: .deletions}]}";
const compareFile = type({
	path: "string > 0",
	status: "'added' | 'removed' | 'modified' | 'changed' | 'renamed' | 'copied'",
	previous: "string | null",
	added: "number.integer >= 0",
	removed: "number.integer >= 0",
});
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: |$)/;
const SUBMIT = "submit_review";
const findingsSchema = type({ path: "string > 0", line: "number.integer > 0", detail: "string > 0" });
const resultSchema = type({ complete: "boolean", findings: findingsSchema.array(), reviewedPaths: "string[]" });

export interface OwnerReviewTarget {
	repository: string;
	pullRequest: number;
	head: string;
	mergeBase: string;
}

interface ReviewAnalysis {
	runId: string;
	patch: string;
	target: OwnerReviewTarget;
	cwd: string;
}

type ReviewAnalyzer = (input: ReviewAnalysis, signal: AbortSignal) => Promise<ToolCall | undefined>;
type ReviewFileStats = typeof compareFile.infer;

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
	compareFiles(
		cwd: string,
		target: OwnerReviewTarget,
		revision: PrRevision,
		signal: AbortSignal,
	): Promise<ReadonlyMap<string, ReviewFileStats>>;
	loadPatch(cwd: string, target: OwnerReviewTarget, base: string, signal: AbortSignal): Promise<string>;
	captureAnalyzer(): ReviewAnalyzer;
	waitForSessionChanges?(signal: AbortSignal): Promise<() => boolean>;
	emit(receipt: OwnerReviewReceiptEvent): void;
}

function parseRequest(request: OwnerReviewParams): OwnerReviewTarget {
	if (request.method === "ocr-delegate") {
		throw new Error(
			"OCR delegate receipts are unavailable: the pinned upstream CLI reads the diff before exclusions.",
		);
	}
	if (request.method !== "omp-review") {
		throw new Error("Unsupported owner review method.");
	}
	const now = Date.now();
	if (
		!Number.isSafeInteger(request.expiresAtMs) ||
		request.expiresAtMs <= now ||
		request.expiresAtMs > now + MAX_ADMISSION_WINDOW_MS
	) {
		throw new Error("Owner review admission deadline must be a UTC epoch millisecond within the next five minutes.");
	}
	if (typeof request.runId !== "string") throw new Error("Owner review run ID must be a UUID string.");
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

function countFindings(call: ToolCall | undefined, files: ReadonlyMap<string, ReviewFileStats>): number {
	if (call?.name !== SUBMIT) {
		throw new Error("Reviewer did not submit a complete structured result.");
	}
	const result = resultSchema(call.arguments);
	if (
		result instanceof type.errors ||
		!result.complete ||
		result.findings.some(finding => !files.has(finding.path) || !finding.detail.trim())
	) {
		throw new Error("Reviewer did not submit a complete structured result for this patch.");
	}
	if (
		result.reviewedPaths.length !== files.size ||
		new Set(result.reviewedPaths).size !== files.size ||
		result.reviewedPaths.some(path => !files.has(path))
	) {
		throw new Error("Review analysis did not cover the full pinned patch.");
	}
	return result.findings.length;
}

/** Check counted changes and each hunk's old/new span against the pinned file stats. */
function checkTextHunks(section: string, stats: ReviewFileStats): void {
	let added = 0;
	let removed = 0;
	let oldRows = 0;
	let newRows = 0;
	let oldEnd = -1;
	let newEnd = -1;
	let inHunk = false;
	for (const line of section.replace(/\n$/, "").split("\n")) {
		const header = HUNK_HEADER.exec(line);
		if (header) {
			if (oldRows !== 0 || newRows !== 0) throw new Error("Pinned review patch has an incomplete hunk.");
			oldRows = Number(header[2] ?? 1);
			newRows = Number(header[4] ?? 1);
			// A zero-width range names the line before the insertion, not its first line.
			const oldStart = Number(header[1]) + Number(oldRows === 0);
			const newStart = Number(header[3]) + Number(newRows === 0);
			if (
				oldStart < oldEnd ||
				newStart < newEnd ||
				oldStart < 1 ||
				newStart < 1 ||
				(oldRows === 0 && newRows === 0)
			) {
				throw new Error("Pinned review patch has invalid or overlapping hunks.");
			}
			oldEnd = oldStart + oldRows;
			newEnd = newStart + newRows;
			if (!Number.isSafeInteger(oldEnd) || !Number.isSafeInteger(newEnd)) {
				throw new Error("Pinned review patch has out-of-range hunks.");
			}
			inHunk = true;
		} else if (inHunk && line.startsWith("+")) {
			added++;
			newRows--;
		} else if (inHunk && line.startsWith("-")) {
			removed++;
			oldRows--;
		} else if (inHunk && line.startsWith(" ")) {
			oldRows--;
			newRows--;
		} else if (inHunk && line !== "\\ No newline at end of file") {
			throw new Error("Pinned review patch has an invalid hunk.");
		}
		if (oldRows < 0 || newRows < 0) throw new Error("Pinned review patch exceeds its hunk bounds.");
	}
	if (oldRows !== 0 || newRows !== 0 || added !== stats.added || removed !== stats.removed) {
		throw new Error("Pinned review patch does not match GitHub's file change counts.");
	}
}

function checkFileMetadata(
	section: string,
	file: ReviewFileStats,
	oldPath: string | undefined,
	newPath: string | undefined,
): void {
	const firstHunk = section.indexOf("\n@@ ");
	const header = firstHunk < 0 ? section : section.slice(0, firstHunk + 1);
	const fromTo = (kind: "rename" | "copy"): boolean => {
		const from = new RegExp(`^${kind} from (.+)$`, "m").exec(header)?.[1];
		const to = new RegExp(`^${kind} to (.+)$`, "m").exec(header)?.[1];
		return (
			from !== undefined &&
			to !== undefined &&
			decodeGitDiffPath(from) === file.previous &&
			decodeGitDiffPath(to) === file.path
		);
	};
	const oldMode = /^old mode ([0-7]{6})$/m.exec(header)?.[1];
	const newMode = /^new mode ([0-7]{6})$/m.exec(header)?.[1];
	const modeChanged = oldMode !== undefined && newMode !== undefined && oldMode !== newMode;
	const valid =
		file.status === "added"
			? oldPath === undefined && newPath === file.path && /^new file mode [0-7]{6}$/m.test(header)
			: file.status === "removed"
				? newPath === undefined && oldPath === file.path && /^deleted file mode [0-7]{6}$/m.test(header)
				: file.status === "renamed" || file.status === "copied"
					? oldPath === file.previous &&
						newPath === file.path &&
						fromTo(file.status === "renamed" ? "rename" : "copy")
					: oldPath === file.path && newPath === file.path && (file.added > 0 || file.removed > 0 || modeChanged);
	if (!valid) throw new Error("Pinned review patch does not match GitHub's file metadata.");
}

/** Match every patch section to independently pinned file identities and hunk counts. */
function checkReviewPatch(patch: string, files: ReadonlyMap<string, ReviewFileStats>): void {
	if (!patch.startsWith("diff --git ") || !patch.endsWith("\n") || Buffer.byteLength(patch) > MAX_PATCH_BYTES) {
		throw new Error("Owner review requires a complete, nonempty patch within the size limit.");
	}
	const remaining = new Set(files.keys());
	for (const section of splitPatchSections(patch)) {
		const { oldPath, newPath } = parseGitDiffSectionPaths(section);
		const path = newPath ?? oldPath;
		if (path === undefined || !remaining.delete(path)) {
			throw new Error("Owner review patch does not match the pinned GitHub file list.");
		}
		if (/^(?:Binary files .* differ|GIT binary patch)$/m.test(section)) {
			throw new Error("Owner review requires a complete text patch for every selected file.");
		}
		const file = files.get(path)!;
		checkFileMetadata(section, file, oldPath, newPath);
		checkTextHunks(section, file);
	}
	if (remaining.size !== 0) throw new Error("Owner review patch omits files from the pinned GitHub file list.");
}

/** Only native RPC admission can start a run; receipt state is neither transcript-backed nor replayed. */
export class RpcOwnerReview {
	readonly #usedIds = new Set<string>();
	#active?: AbortController;
	#receipt?: Readonly<OwnerReviewReceiptEvent>;

	constructor(private readonly runtime: OwnerReviewRuntime) {}

	start(request: OwnerReviewParams): Promise<void> {
		const target = parseRequest(request);
		const { runId } = request;
		if (this.#usedIds.has(runId)) throw new Error("Owner review run ID was already used on this RPC connection.");
		const analyze = this.runtime.captureAnalyzer();
		this.#usedIds.add(runId);
		this.reset();
		const controller = new AbortController();
		this.#active = controller;
		return this.#run(target, runId, analyze, controller)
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
		analyze: ReviewAnalyzer,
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
		const files = await this.runtime.compareFiles(cwd, target, revision, signal);
		checkCurrent();
		const patch = await this.runtime.loadPatch(cwd, target, revision.base, signal);
		checkCurrent();
		checkReviewPatch(patch, files);
		const result = await analyze({ runId, patch, target, cwd }, signal);
		checkCurrent();
		const openFindings = countFindings(result, files);
		for (;;) {
			const stillSettled = await this.runtime.waitForSessionChanges?.(signal);
			checkCurrent();
			const latest = await this.runtime.resolveRevision(cwd, target, signal);
			checkCurrent();
			if (
				latest.head !== target.head ||
				latest.base !== revision.base ||
				latest.changedFiles !== revision.changedFiles
			) {
				throw new Error("Pull request revisions changed during review.");
			}
			if (!stillSettled || stillSettled()) break;
		}
		const receipt: OwnerReviewReceiptEvent = {
			type: "owner_review_receipt",
			version: OWNER_REVIEW_RECEIPT_VERSION,
			...target,
			runId,
			sessionId,
			method: "omp-review",
			startedAt,
			completedAt: new Date().toISOString(),
			verdict: openFindings === 0 ? "clean" : "findings",
			openFindings,
			summary: openFindings === 0 ? "No open findings." : `${openFindings} open finding(s).`,
		};
		this.runtime.emit(receipt);
		checkCurrent();
		this.#receipt = Object.freeze(receipt);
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

async function compareFiles(
	cwd: string,
	target: OwnerReviewTarget,
	revision: PrRevision,
	signal: AbortSignal,
): Promise<ReadonlyMap<string, ReviewFileStats>> {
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
	// GitHub returns at most 300 changed files, even when commits are paginated.
	if (
		revision.changedFiles > 300 ||
		!Array.isArray(comparison.files) ||
		comparison.files.length !== revision.changedFiles
	) {
		throw new Error("GitHub did not return the full pinned file list.");
	}
	const files = new Map<string, ReviewFileStats>();
	for (const item of comparison.files) {
		const file = compareFile(item);
		if (
			file instanceof type.errors ||
			files.has(file.path) ||
			((file.status === "renamed" || file.status === "copied") && !file.previous)
		) {
			throw new Error("Invalid pinned GitHub file list.");
		}
		files.set(file.path, file);
	}
	return files;
}

function loadPatch(cwd: string, target: OwnerReviewTarget, base: string, signal: AbortSignal): Promise<string> {
	return github.text(cwd, [...compareArgs(target, base), "--header", "Accept: application/vnd.github.diff"], signal, {
		repoProvided: true,
		trimOutput: false,
	});
}

async function analyzePatch(
	session: AgentSession,
	model: Model<"openai-codex-responses">,
	{ runId, patch, target, cwd }: ReviewAnalysis,
	signal: AbortSignal,
): Promise<ToolCall | undefined> {
	const maxTokens = Math.min(8192, model.maxTokens ?? 8192);
	// Budget conservatively by bytes. Refuse rather than truncate or compact this input.
	let inputBytes = Buffer.byteLength(patch);
	if (model.contextWindow === null || inputBytes + maxTokens + 2048 > model.contextWindow) {
		throw new Error("The full review patch does not fit the active model's context window.");
	}
	const tool: Tool = {
		name: SUBMIT,
		description: "Return completion and actionable findings for the full patch.",
		parameters: resultSchema,
	};
	const costGate = session.costGate;
	costGate.admit();
	const journal = journalCompletion(session.sessionManager, { purpose: "owner-review", usageOnly: true });
	const requestSession = `${session.sessionId}:owner-review:${runId}`;
	const messages: Message[] = [{ role: "user", content: patch, timestamp: Date.now() }];
	const apiKey = await resolveApiKeyOnce(session.modelRegistry.resolver(model, session.sessionId), signal);
	if (!apiKey) throw new Error("Owner review requires a credential for the supervised Codex session.");
	const maxInFlightRequests = validateProviderMaxInFlightRequests(
		cfgProvidersMaxInFlightRequests.get(session.settings),
	);
	const usedReads = new Set<string>();
	try {
		for (;;) {
			signal.throwIfAborted();
			if (usedReads.size !== 0) costGate.admit();
			const context = { systemPrompt: [reviewPrompt], messages, tools: [tool, readOwnerReviewContextTool] };
			if (obfuscateProviderContext(session.obfuscator, context) !== context) {
				throw new Error("Pinned review input requires redaction and cannot be reviewed in full.");
			}
			const { message, call } = await completeNativeCodexToolTurn(model, context, {
				signal,
				sessionId: requestSession,
				apiKey,
				maxTokens,
				maxInFlightRequests,
			});
			costGate.record(message.usage.cost.total);
			journal?.(message);
			if (call?.name !== readOwnerReviewContextTool.name) return call;
			const request = JSON.stringify(call.arguments);
			if (usedReads.size === 8 || usedReads.has(request))
				throw new Error("Pinned review context read budget exhausted.");
			usedReads.add(request);
			const text = await readOwnerReviewContext(cwd, target, call.arguments, signal);
			// Account conservatively for replay of the full assistant turn and context response.
			inputBytes += Buffer.byteLength(request) + Buffer.byteLength(text) + 256;
			if (inputBytes > MAX_PATCH_BYTES || inputBytes + maxTokens + 2048 > model.contextWindow) {
				throw new Error("Pinned review context exceeds the model budget.");
			}
			// Replay only the authoritative arguments, not the adapter's recovery projection.
			messages.push(
				{ ...message, content: [call], providerPayload: undefined },
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text }],
					isError: false,
					timestamp: Date.now(),
				},
			);
		}
	} finally {
		session.releaseSideSession(requestSession);
	}
}

export function createRpcOwnerReview(
	session: AgentSession,
	emit: OwnerReviewRuntime["emit"],
	waitForSessionChanges: NonNullable<OwnerReviewRuntime["waitForSessionChanges"]>,
): RpcOwnerReview {
	return new RpcOwnerReview({
		currentSession: () => ({
			sessionId: session.sessionManager.getSessionId(),
			cwd: session.sessionManager.getCwd(),
		}),
		resolveRevision,
		compareFiles,
		loadPatch,
		captureAnalyzer: () => {
			const selected = session.model;
			const spec = selected ? `${selected.provider}/${selected.id}` : "";
			if (
				!selected ||
				!roleDefaultModels()["owner-review"]?.includes(spec) ||
				toReasoningEffort(session.thinkingLevel) !== Effort.High
			) {
				throw new Error("Managed owner review requires the configured bundled SOL model at high effort.");
			}
			const { model } = resolveBundledModelSpec(spec, "owner review model");
			// A workspace override can preserve the selection label while changing its request route.
			if (
				model.api !== "openai-codex-responses" ||
				model.baseUrl !== CODEX_BASE_URL ||
				model.transport !== undefined ||
				(model.requestModelId ?? model.id) !== model.id ||
				selected.api !== model.api ||
				selected.baseUrl !== model.baseUrl ||
				selected.transport !== model.transport ||
				(selected.headers !== undefined && Object.keys(selected.headers).length !== 0) ||
				(selected.providerType ?? selected.provider) !== (model.providerType ?? model.provider) ||
				(selected.requestModelId ?? selected.id) !== model.id
			) {
				throw new Error("Managed owner review requires the official full Codex Responses route.");
			}
			// The catalog materializes API-specific nested settings; the runtime discriminator above guards the generic cast.
			const nativeModel = { ...(model as Model<"openai-codex-responses">), headers: undefined };
			return (input, signal) => analyzePatch(session, nativeModel, input, signal);
		},
		waitForSessionChanges,
		emit,
	});
}
