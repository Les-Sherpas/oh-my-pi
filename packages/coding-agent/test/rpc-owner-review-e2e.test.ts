import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type } from "@oh-my-pi/omptype";
import { isRecord, readJsonl, TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { sse, textEvents, toolEvents } from "../../ai/test/fixtures/openai-responses-server";
import { assistantMessage } from "./helpers/agent-session-setup";
import { commitFiles, git, initRepo } from "./helpers/tcodingagen38";

const MODEL = "gpt-6.2-sol";
const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const AUTH_TOKEN = "test-loopback-only";
const SUBMIT = "submit_review";
const FILE = "limits.ts";
const CALLER = "caller.ts";
const CALLER_TEXT = "export const fallback = 3;\n";
const DUMMY_CREDENTIAL = `ghp_${"AbCd1234EfGh5678IjKl9012MnOp3456QrSt"}`;
const REDACTED_CALLER = `${DUMMY_CREDENTIAL}.ts`;
const READ = "read_review_context";

type Frame = Record<string, unknown>;
const codexReviewRequest = type({
	model: "string",
	input: type({ "role?": "string", "content?": type({ "text?": "string" }).array(), "output?": "string" }).array(),
	reasoning: { effort: "string" },
	tools: type({ name: "string" }).array(),
});
type CodexReviewRequest = typeof codexReviewRequest.infer;

// The metadata fixture is a POSIX gh executable on PATH.
test.skipIf(process.platform === "win32")(
	"omp-review receipts over real RPC stdio",
	async () => {
		await using temp = await TempDir.create("omp-rpc-owner-review-");
		const cwd = temp.join("checkout");
		await fs.mkdir(cwd);
		await initRepo(cwd);
		await commitFiles(cwd, { [FILE]: "export const batchLimit = 3;\n", [CALLER]: CALLER_TEXT }, "base");
		const mergeBase = (await git(cwd, ["rev-parse", "HEAD"])).trim();
		await commitFiles(cwd, { [FILE]: "export const batchLimit = 0;\n" }, "PR head");
		const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
		const patch = (
			await git(cwd, [
				"diff",
				"--abbrev=7",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				"--src-prefix=a/",
				"--dst-prefix=b/",
				mergeBase,
				head,
				"--",
			])
		).trimEnd();
		// The base branch advanced independently after the PR diverged.
		await git(cwd, ["checkout", "--detach", mergeBase]);
		await git(cwd, ["commit", "--allow-empty", "-m", "advance base"]);
		const baseTip = (await git(cwd, ["rev-parse", "HEAD"])).trim();
		// Neither the checked-out revision nor the dirty file is the PR head.
		await Bun.write(path.join(cwd, FILE), "export const batchLimit = 99;\n");

		const metadata = {
			number: 1,
			state: "open",
			changed_files: 1,
			head: { sha: head },
			base: { sha: baseTip, repo: { full_name: "owner/repo" } },
		};
		const compare = `/repos/owner/repo/compare/${baseTip}...${head}`;
		const limitedFiles = temp.join("truncated-compare");
		const alternatePatch = temp.join("alternate-pinned-patch");
		const contextReads = temp.join("context-reads");
		await Bun.write(contextReads, "");
		const gh = temp.join("bin", "gh");
		await Bun.write(
			gh,
			`#!/bin/sh
if [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ]; then
  if [ "$#" -eq 4 ] && [ "$4" = /repos/owner/repo/pulls/1 ]; then
    if [ -f '${limitedFiles}' ]; then
      printf '%s\\n' '${JSON.stringify({ ...metadata, changed_files: 301 })}'
    else
      printf '%s\\n' '${JSON.stringify(metadata)}'
    fi
    exit 0
  fi
  if [ "$#" -eq 6 ] && [ "$4" = '${compare}' ]; then
    if [ "$5" = --jq ] && [ "$6" = '{mergeBase: .merge_base_commit.sha, files: [.files[] | {path: .filename, status, previous: .previous_filename, added: .additions, removed: .deletions}]}' ]; then
      printf '%s\\n' '${JSON.stringify({ mergeBase, files: [{ path: FILE, status: "modified", previous: null, added: 1, removed: 1 }] })}'
      exit 0
    fi
    if [ "$5" = --header ] && [ "$6" = 'Accept: application/vnd.github.diff' ]; then
      if [ -f '${alternatePatch}' ]; then
        cat '${alternatePatch}'
        exit 0
      fi
      cat <<'PATCH'
${patch}
PATCH
      exit 0
    fi
  fi
fi
if [ "$1" = api ] && [ "$2" = graphql ] && [ "$3" = --hostname ] && [ "$4" = github.com ]; then
  printf '%s\\n' "\${12}" >> '${contextReads}'
  if [ "$8" = owner=owner ] && [ "\${10}" = name=repo ] &&
     { [ "\${12}" = 'expression=${head}:${CALLER}' ] || [ "\${12}" = 'expression=${head}:${REDACTED_CALLER}' ]; }; then
    printf '%s\\n' '${JSON.stringify({ data: { repository: { object: { text: CALLER_TEXT, byteSize: Buffer.byteLength(CALLER_TEXT), isBinary: false } } } })}'
    exit 0
  fi
fi
printf 'unexpected gh arguments: %s\\n' "$*" >&2
exit 1
`,
		);
		await fs.chmod(gh, 0o755);

		const failedReplyKinds = [
			"text-only",
			"partial-coverage",
			"incomplete",
			"missing-item-done",
			"malformed-final-args",
			"blank-final-args",
			"wrong-item-id",
			"wrong-response-id",
			"response-done-alias",
			"missing-response-status",
			"eof-flushed-terminal",
			"invalid-context-evidence",
			"missing-context",
			"unsupported-media-type",
		] as const;
		const navigationRaces = [
			{ name: "host-veto", extension: false, commit: false },
			{ name: "extension-veto", extension: true, commit: false },
			{ name: "host-move", extension: false, commit: true },
			{ name: "extension-move", extension: true, commit: true },
		].map(race => ({
			...race,
			entered: Promise.withResolvers<void>(),
			finish: Promise.withResolvers<void>(),
		}));
		const replyKinds = [
			"clean",
			"tree-clean",
			"context",
			"findings",
			...failedReplyKinds,
			...navigationRaces.map(race => race.name),
			"redacted-context-path",
		];
		const requests: CodexReviewRequest[] = [];
		let providerCalls = 0;
		const endpoint = new URL(CODEX_URL).pathname;
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const index = ++providerCalls;
				if (request.method !== "POST" || new URL(request.url).pathname !== endpoint) {
					return new Response("Unexpected provider endpoint", { status: 404 });
				}
				if (request.headers.get("authorization") !== `Bearer ${AUTH_TOKEN}`) {
					return new Response("Missing fixture credential", { status: 401 });
				}
				const body =
					request.headers.get("content-encoding") === "zstd"
						? JSON.parse(new TextDecoder().decode(await Bun.zstdDecompress(await request.bytes())))
						: await request.json();
				requests.push(codexReviewRequest.assert(body));
				const kind = replyKinds[index - 1];
				if (kind === undefined) return new Response("Unexpected review request", { status: 400 });
				const race = navigationRaces.find(candidate => candidate.name === kind);
				if (race) {
					race.entered.resolve();
					await untilAborted(request.signal, race.finish.promise);
				}
				if (kind === "unsupported-media-type") return new Response("Unsupported media type", { status: 415 });
				const responseId = `response_${index}`;
				const read =
					kind === "context" ||
					kind === "missing-context" ||
					kind === "invalid-context-evidence" ||
					kind === "redacted-context-path";
				const findings =
					kind === "findings" ? [{ path: FILE, line: 1, detail: "The zero limit disables batching." }] : [];
				const args = JSON.stringify(
					read
						? {
								side: "head",
								path:
									kind === "missing-context"
										? "missing.ts"
										: kind === "redacted-context-path"
											? REDACTED_CALLER
											: CALLER,
							}
						: { complete: true, findings, reviewedPaths: kind === "partial-coverage" ? [] : [FILE] },
				);
				if (kind === "text-only") return sse(textEvents(args, responseId));
				const events = toolEvents(read ? READ : SUBMIT, args, responseId, `call_${index}`);
				for (const event of events) {
					if (event.type === "response.output_item.done" && isRecord(event.item)) {
						switch (kind) {
							case "missing-item-done":
								// Neither a keyed argument terminal nor the response's snapshot closes the item.
								Object.assign(event, {
									type: "response.function_call_arguments.done",
									item_id: event.item.id,
									arguments: args,
								});
								delete event.item;
								break;
							case "malformed-final-args":
								event.item.arguments = args.slice(0, -1);
								break;
							case "blank-final-args":
							case "invalid-context-evidence":
								event.item.arguments = "";
								break;
							case "wrong-item-id":
								event.item.id = `${event.item.id}_different`;
								break;
						}
					}
					if (event.type === "response.completed" && isRecord(event.response)) {
						switch (kind) {
							case "incomplete":
								event.type = "response.incomplete";
								event.response.status = "incomplete";
								event.response.incomplete_details = { reason: "max_output_tokens" };
								break;
							case "wrong-response-id":
								event.response.id = `${responseId}_different`;
								break;
							case "response-done-alias":
								event.type = "response.done";
								break;
							case "missing-response-status":
								delete event.response.status;
								break;
						}
					}
				}
				if (kind === "eof-flushed-terminal") {
					// All prior frames are dispatched normally; only EOF can flush the final JSON.
					return new Response(events.map(event => `data: ${JSON.stringify(event)}`).join("\n\n"), {
						headers: { "content-type": "text/event-stream" },
					});
				}
				return sse(events);
			},
		});

		const sessionId = crypto.randomUUID();
		const sessions = temp.join("sessions");
		const seeded = SessionManager.create(cwd, sessions, undefined, { sessionId });
		seeded.appendModelChange(`openai-codex/${MODEL}`);
		seeded.appendThinkingLevelChange("high");
		seeded.appendMessage({ role: "user", content: "tree fixture", timestamp: Date.now() });
		const cancelledLeaf = seeded.appendMessage(assistantMessage("cancelled target"));
		const earlierLeaf = seeded.appendMessage(assistantMessage("earlier target"));
		const activeLeaf = seeded.appendMessage(assistantMessage("current target"));
		const journalPath = seeded.getSessionFile()!;
		await seeded.close();
		const treeExtension = temp.join("tree-extension.ts");
		const delayNavigation = temp.join("delay-navigation");
		await Bun.write(
			treeExtension,
			`export default function (pi) {
  pi.on("session_before_tree", async (event, ctx) => {
    if (await Bun.file(${JSON.stringify(delayNavigation)}).exists()) {
      return { cancel: !(await ctx.ui.confirm("fixture-review-nav", "Commit the fixture navigation?")) };
    }
    if (event.preparation.targetId === ${JSON.stringify(cancelledLeaf)}) return { cancel: true };
  });
  pi.registerCommand("fixture-tree", {
    handler: async (target, ctx) => { await ctx.navigateTree(target.trim()); },
  });
}`,
		);
		const home = temp.join("home");
		const preload = temp.join("fetch.mjs");
		// Keep the bundled route and wire model untouched; redirect only at the child process's I/O boundary.
		await Bun.write(
			preload,
			`import { setProviderHooks } from ${JSON.stringify(path.join(import.meta.dir, "../../ai/src/provider-hooks.ts"))};
const unusedReviewHook = { stream() { throw new Error("Managed review must not use a registered stream hook"); } };
setProviderHooks("openai-codex", unusedReviewHook);
const fetchLoopback = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = input instanceof Request ? input.url : String(input);
	const method = init?.method ?? (input instanceof Request ? input.method : "GET");
	if (url !== ${JSON.stringify(CODEX_URL)} || method !== "POST") {
		throw new Error("RPC fixture blocked unexpected fetch");
	}
	const request = new Request(input, init);
	if (request.redirect === "follow") throw new Error("Review fetch must not follow redirects");
	setProviderHooks("openai-codex", unusedReviewHook);
	return fetchLoopback(${JSON.stringify(new URL(endpoint, server.url).href)}, {
		method: request.method,
		headers: request.headers,
		body: request.body,
		signal: request.signal,
		redirect: "error",
	});
};
globalThis.WebSocket = class {
	constructor() { throw new Error("RPC fixture blocked WebSocket"); }
};`,
		);
		const deadline = AbortSignal.timeout(30_000);
		const child = Bun.spawn(
			[
				process.execPath,
				"--preload",
				preload,
				path.join(import.meta.dir, "../src/cli.ts"),
				"--mode",
				"rpc",
				"--offline",
				"--no-extensions",
				"--extension",
				treeExtension,
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				"--no-title",
				"--provider",
				"openai-codex",
				"--model",
				MODEL,
				"--thinking",
				"high",
			],
			{
				cwd,
				env: {
					HOME: home,
					PATH: [temp.join("bin"), Bun.env.PATH].filter(Boolean).join(path.delimiter),
					TMPDIR: temp.path(),
					XDG_CONFIG_HOME: home,
					XDG_DATA_HOME: home,
					XDG_CACHE_HOME: home,
					PI_CODING_AGENT_DIR: path.join(home, ".omp", "agent"),
					OMP_DAEMON_DIR: temp.join("daemon"),
					OPENAI_CODEX_OAUTH_TOKEN: AUTH_TOKEN,
					PI_CODEX_WEBSOCKET: "0",
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
					AWS_EC2_METADATA_DISABLED: "true",
					NO_COLOR: "1",
					NODE_ENV: "test",
					PI_TEST_RUNTIME: "1",
				},
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderrLimit = 64 * 1024;
		let stderrBytes = 0;
		const stderr = child.stderr.pipeTo(
			new WritableStream<Uint8Array>({
				write(chunk) {
					stderrBytes = Math.min(stderrBytes + chunk.byteLength, stderrLimit + 1);
				},
			}),
		);
		const stderrSummary = () =>
			`stderr discarded (${stderrBytes > stderrLimit ? `>${stderrLimit}` : stderrBytes} bytes observed)`;
		const frames = readJsonl<Frame>(child.stdout, deadline);
		const receipts: Frame[] = [];
		const seenFailures: unknown[] = [];
		const expectedFailures: string[] = [];
		const outcomes = new Map<unknown, Frame>();
		const promptResults = new Map<unknown, Frame>();
		const observe = (frame: Frame) => {
			if (frame.type === "owner_review_receipt") receipts.push(frame);
			if (frame.type === "owner_review_failed") seenFailures.push(frame.runId);
			if (frame.type === "owner_review_receipt" || frame.type === "owner_review_failed")
				outcomes.set(frame.runId, frame);
			if (frame.type === "prompt_result") promptResults.set(frame.id, frame);
		};
		const awaitFrame = async (label: string, matches: (frame: Frame) => boolean): Promise<Frame> => {
			for (;;) {
				const { done, value } = await frames.next();
				if (done) {
					child.kill("SIGKILL");
					throw new Error(
						`RPC ${deadline.aborted ? "timed out" : "closed"} awaiting ${label}; ${stderrSummary()}`,
					);
				}
				observe(value);
				if (matches(value)) return value;
			}
		};
		const request = async (fields: Frame & { id: string; type: string }, success = true): Promise<unknown> => {
			child.stdin.write(`${JSON.stringify(fields)}\n`);
			await child.stdin.flush();
			const reply = await awaitFrame(fields.id, frame => frame.type === "response" && frame.id === fields.id);
			expect(reply).toMatchObject({ command: fields.type, success });
			return reply.data;
		};
		const target = { repository: "owner/repo", pullRequest: 1, head, mergeBase, method: "omp-review" };
		const start = async (id: string, base = mergeBase): Promise<string> => {
			const runId = crypto.randomUUID();
			expect(
				await request({
					type: "owner_review",
					id,
					runId,
					...target,
					mergeBase: base,
					expiresAtMs: Date.now() + 30_000,
				}),
			).toEqual({ runId });
			return runId;
		};
		const take = (id: string, runId: string) => request({ type: "take_owner_review_receipt", id, runId });
		const isOutcome = (frame: Frame) => frame.type === "owner_review_receipt" || frame.type === "owner_review_failed";
		const extensionNavigate = async (id: string, entryId: string): Promise<void> => {
			await request({ type: "prompt", id, message: `/fixture-tree ${entryId}` });
			const result =
				promptResults.get(id) ?? (await awaitFrame(id, frame => frame.type === "prompt_result" && frame.id === id));
			expect(result).toMatchObject({ status: "completed", agentInvoked: false });
		};

		try {
			expect(await awaitFrame("ready", frame => frame.type === "ready")).toMatchObject({
				protocolVersion: 1,
				ownerReviewReceiptVersion: 1,
			});
			const rejectedRunId = crypto.randomUUID();
			await request(
				{ type: "owner_review", id: "expired-admission", runId: rejectedRunId, ...target, expiresAtMs: 0 },
				false,
			);
			await request(
				{
					type: "owner_review",
					id: "ocr-admission",
					runId: rejectedRunId,
					...target,
					method: "ocr-delegate",
					expiresAtMs: Date.now() + 30_000,
				},
				false,
			);
			expect(await take("ocr-lookup", rejectedRunId)).toEqual({ receipt: null });

			// A selectable bundled Codex model is not necessarily authorized to issue receipts.
			const unsupportedRunId = crypto.randomUUID();
			await request({
				type: "set_model",
				id: "select-unsupported",
				provider: "openai-codex",
				modelId: "gpt-6.2-astra",
				thinkingLevel: "high",
			});
			await request(
				{
					type: "owner_review",
					id: "unsupported-model-admission",
					runId: unsupportedRunId,
					...target,
					expiresAtMs: Date.now() + 30_000,
				},
				false,
			);
			expect(await take("unsupported-model-lookup", unsupportedRunId)).toEqual({ receipt: null });
			expect(providerCalls).toBe(0);
			await request({
				type: "set_model",
				id: "restore-approved",
				provider: "openai-codex",
				modelId: MODEL,
				thinkingLevel: "high",
			});

			// A pipelined review must start in the new session, not the one the switch is about to retire.
			const runId = crypto.randomUUID();
			for (const command of [
				{
					type: "open_session",
					id: "switch",
					sessionId,
					sessionDir: sessions,
					provider: "openai-codex",
					modelId: MODEL,
				},
				{ type: "owner_review", id: "review", runId, ...target, expiresAtMs: Date.now() + 30_000 },
				{ type: "abort_and_deliver_queue", id: "noop-abort" },
			]) {
				child.stdin.write(`${JSON.stringify(command)}\n`);
			}
			await child.stdin.flush();
			expect(
				await awaitFrame("new session", frame => frame.type === "response" && frame.id === "switch"),
			).toMatchObject({
				success: true,
				data: { cancelled: false, resumed: true },
			});
			expect(
				await awaitFrame("review admission", frame => frame.type === "response" && frame.id === "review"),
			).toMatchObject({
				success: true,
				data: { runId },
			});
			expect(
				await awaitFrame("no-op abort", frame => frame.type === "response" && frame.id === "noop-abort"),
			).toMatchObject({
				success: true,
				data: { aborted: false },
			});
			const receipt =
				receipts.find(frame => frame.runId === runId) ?? (await awaitFrame("review outcome", isOutcome));
			expect(receipt).toMatchObject({
				type: "owner_review_receipt",
				version: 1,
				runId,
				...target,
				verdict: "clean",
				openFindings: 0,
				sessionId,
				startedAt: expect.any(String),
				completedAt: expect.any(String),
				summary: expect.any(String),
			});
			expect(await take("first-lookup", runId)).toEqual({ receipt });
			expect(await take("second-lookup", runId)).toEqual({ receipt });
			expect(await take("different-run-lookup", crypto.randomUUID())).toEqual({ receipt: null });

			const { leafId } = type({ leafId: "string" }).assert(await request({ type: "get_tree", id: "review-leaf" }));
			expect(await request({ type: "navigate_tree", id: "native-same-leaf", entryId: leafId })).toMatchObject({
				cancelled: false,
			});
			expect(await take("native-same-leaf-proof", runId)).toEqual({ receipt });
			expect(
				await request({ type: "navigate_tree", id: "native-cancelled-leaf", entryId: cancelledLeaf }),
			).toMatchObject({ cancelled: true });
			expect(await take("native-cancelled-leaf-proof", runId)).toEqual({ receipt });
			await extensionNavigate("extension-same-leaf", leafId);
			expect(await take("extension-same-leaf-proof", runId)).toEqual({ receipt });
			await extensionNavigate("extension-cancelled-leaf", cancelledLeaf);
			expect(await take("extension-cancelled-leaf-proof", runId)).toEqual({ receipt });

			expect(await request({ type: "navigate_tree", id: "native-new-leaf", entryId: earlierLeaf })).toMatchObject({
				cancelled: false,
			});
			expect(await take("native-new-leaf-proof", runId)).toEqual({ receipt: null });
			const secondRunId = await start("tree-review");
			const treeReceipt = await awaitFrame("tree review outcome", isOutcome);
			expect(treeReceipt).toMatchObject({ type: "owner_review_receipt", runId: secondRunId, verdict: "clean" });
			expect(await take("tree-review-lookup", secondRunId)).toEqual({ receipt: treeReceipt });
			await extensionNavigate("extension-new-leaf", activeLeaf);
			expect(await take("extension-new-leaf-proof", secondRunId)).toEqual({ receipt: null });

			const findingsRunId = await start("findings");
			const findingsReceipt = await awaitFrame("findings outcome", isOutcome);
			expect(findingsReceipt).toMatchObject({
				type: "owner_review_receipt",
				runId: findingsRunId,
				...target,
				verdict: "findings",
				openFindings: 1,
			});
			expect(await take("findings-lookup", findingsRunId)).toEqual({ receipt: findingsReceipt });

			const failures = [
				["wrong-base", head, 4] as const,
				...failedReplyKinds.map((kind, index) => [kind, mergeBase, index + 5] as const),
			];
			for (const [label, base, expectedCalls] of failures) {
				const failedRun = await start(label, base);
				expectedFailures.push(failedRun);
				expect(await awaitFrame(`${label} outcome`, isOutcome)).toEqual({
					type: "owner_review_failed",
					version: 1,
					runId: failedRun,
					status: "failed",
				});
				expect(await take(`${label}-lookup`, failedRun)).toEqual({ receipt: null });
				expect(providerCalls, label).toBe(expectedCalls);
				if (label === "invalid-context-evidence") {
					expect(await Bun.file(contextReads).text()).toBe(`expression=${head}:${CALLER}\n`);
				}
			}
			for (const { input, model, tools, reasoning } of requests) {
				expect(model).toBe(MODEL);
				expect(reasoning.effort).toBe("high");
				expect(tools.map(tool => tool.name)).toEqual([SUBMIT, READ]);
				const parts = input
					.filter(item => item.role === "user")
					.flatMap(item => item.content?.map(part => part.text?.trimEnd()) ?? []);
				expect(parts).toEqual([patch]);
			}

			expect(requests[3].input.filter(item => item.role !== "developer" && item.role !== "user")).toMatchObject([
				{
					type: "function_call",
					call_id: "call_3",
					name: READ,
					arguments: JSON.stringify({ side: "head", path: CALLER }),
				},
				{ type: "function_call_output", call_id: "call_3", output: CALLER_TEXT },
			]);

			const raceReceipts: Frame[] = [];
			await Bun.write(delayNavigation, "");
			const childExit = new AbortController();
			void child.exited.then(code => childExit.abort(code));
			const raceDeadline = AbortSignal.any([deadline, childExit.signal]);
			const awaitRace = async <T>(label: string, pending: Promise<T> | (() => Promise<T>)): Promise<T> => {
				try {
					return await untilAborted(raceDeadline, pending);
				} catch (cause) {
					if (!childExit.signal.aborted) throw cause;
					throw new Error(`RPC exited (${await child.exited}) awaiting ${label}; ${stderrSummary()}`, { cause });
				}
			};
			const usageCount = (label: string) =>
				awaitRace(
					label,
					async () =>
						parseSessionEntries(await Bun.file(journalPath).text()).filter(
							entry => entry.type === "model_usage" && entry.purpose === "owner-review",
						).length,
				);
			for (const race of navigationRaces) {
				const racedRunId = await start(race.name);
				await awaitRace(`${race.name} provider entry`, race.entered.promise);
				const navId = `${race.name}-navigation`;
				const targetLeaf = race.extension && race.commit ? activeLeaf : earlierLeaf;
				const navigation = race.extension
					? { type: "prompt", id: navId, message: `/fixture-tree ${targetLeaf}` }
					: { type: "navigate_tree", id: navId, entryId: targetLeaf };
				child.stdin.write(`${JSON.stringify(navigation)}\n`);
				await child.stdin.flush();
				const confirm = await awaitFrame(
					navId,
					frame =>
						(frame.type === "extension_ui_request" && frame.title === "fixture-review-nav") ||
						(frame.type === "response" && frame.id === navId && (!race.extension || frame.success === false)),
				);

				expect(confirm).toMatchObject({ type: "extension_ui_request", method: "confirm" });
				// Wait for persisted usage before answering the navigation confirmation. Darwin can miss the file event.
				const usage = `${race.name} review usage`;
				let before: number | undefined;
				let count: number | undefined;
				try {
					before = count = await usageCount(usage);
					race.finish.resolve();
					while ((count = await usageCount(usage)) <= before) await Bun.sleep(10);
				} catch (cause) {
					if (childExit.signal.aborted || !deadline.aborted) throw cause;
					throw new Error(
						`${race.name}: review usage did not advance (${before ?? "unread"} → ${count ?? "unread"})`,
						{
							cause,
						},
					);
				}
				child.stdin.write(
					`${JSON.stringify({ type: "extension_ui_response", id: confirm.id, confirmed: race.commit })}\n`,
				);
				await child.stdin.flush();

				const settled = await awaitFrame(
					navId,
					frame => frame.id === navId && frame.type === (race.extension ? "prompt_result" : "response"),
				);
				expect(settled).toMatchObject(
					race.extension
						? { status: "completed", agentInvoked: false }
						: { success: true, data: { cancelled: !race.commit } },
				);
				const outcome =
					outcomes.get(racedRunId) ??
					(await awaitFrame(`${race.name} outcome`, frame => frame.runId === racedRunId && isOutcome(frame)));
				if (race.commit) {
					expectedFailures.push(racedRunId);
					expect(outcome).toMatchObject({ type: "owner_review_failed", status: "cancelled" });
					expect(await take(`${race.name}-lookup`, racedRunId)).toEqual({ receipt: null });
				} else {
					expect(outcome).toMatchObject({ type: "owner_review_receipt", verdict: "clean" });
					expect(await take(`${race.name}-lookup`, racedRunId)).toEqual({ receipt: outcome });
					raceReceipts.push(outcome);
				}
			}
			// The pinned blob is fetched, but a transformed call label must not reach a second inference.
			const redactedContext = await start("redacted-context-path");
			expectedFailures.push(redactedContext);
			expect(await awaitFrame("provider context path redaction outcome", isOutcome)).toMatchObject({
				type: "owner_review_failed",
				runId: redactedContext,
				status: "failed",
			});
			expect((await Bun.file(contextReads).text()).endsWith(`expression=${head}:${REDACTED_CALLER}\n`)).toBe(true);
			expect(await take("redacted-context-path-lookup", redactedContext)).toEqual({ receipt: null });
			expect(providerCalls).toBe(replyKinds.length);

			// Credential-pattern filtering in the built-in encoder must stop the run, not send a redacted diff.
			await Bun.write(
				alternatePatch,
				`${patch.replace("+export const batchLimit = 0;", `+export const batchLimit = 0; // ${DUMMY_CREDENTIAL}`)}\n`,
			);
			const providerRedaction = await start("provider-redaction");
			expectedFailures.push(providerRedaction);
			expect(await awaitFrame("provider redaction outcome", isOutcome)).toMatchObject({
				type: "owner_review_failed",
				runId: providerRedaction,
				status: "failed",
			});
			expect(await take("provider-redaction-lookup", providerRedaction)).toEqual({ receipt: null });
			expect(providerCalls).toBe(replyKinds.length);
			await fs.rm(alternatePatch);

			// Session redaction has the same fail-closed effect using a harmless fixture word.
			await request({
				type: "register_secret",
				id: "redact-fixture-text",
				secret: "review-dummy",
				value: "batchLimit",
				expiresAt: Date.now() + 30_000,
				tools: ["bash"],
			});
			const sessionRedaction = await start("session-redaction");
			expectedFailures.push(sessionRedaction);
			expect(await awaitFrame("session redaction outcome", isOutcome)).toMatchObject({
				type: "owner_review_failed",
				runId: sessionRedaction,
				status: "failed",
			});
			expect(await take("session-redaction-lookup", sessionRedaction)).toEqual({ receipt: null });
			expect(providerCalls).toBe(replyKinds.length);
			await Bun.write(limitedFiles, "");
			const truncatedRun = await start("truncated-compare");
			expectedFailures.push(truncatedRun);
			expect(await awaitFrame("truncated compare", isOutcome)).toMatchObject({
				type: "owner_review_failed",
				runId: truncatedRun,
				status: "failed",
			});
			expect(await take("truncated-lookup", truncatedRun)).toEqual({ receipt: null });
			expect(providerCalls).toBe(replyKinds.length);
			await child.stdin.end();
			for await (const frame of frames) observe(frame);
			expect(await untilAborted(deadline, child.exited), stderrSummary()).toBe(0);
			expect(providerCalls).toBe(replyKinds.length);
			expect(receipts).toEqual([receipt, treeReceipt, findingsReceipt, ...raceReceipts]);
			expect(seenFailures).toEqual(expectedFailures);
		} finally {
			child.kill("SIGKILL");
			await Promise.all([child.exited, stderr, frames.return(undefined)]);
		}
	},
	45_000,
);
