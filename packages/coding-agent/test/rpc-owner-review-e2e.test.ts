import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { readJsonl, TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { sse, textEvents, toolEvents } from "../../ai/test/fixtures/openai-responses-server";
import { commitFiles, git, initRepo } from "./helpers/tcodingagen38";

const MODEL = "gpt-6.2-sol";
const CODEX_URL = "https://chatgpt.com/backend-api/codex/responses";
const AUTH_TOKEN = "test-loopback-only";
const SUBMIT = "submit_review";
const FILE = "limits.ts";
const CALLER = "caller.ts";
const CALLER_TEXT = "export const fallback = 3;\n";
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
      cat <<'PATCH'
${patch}
PATCH
      exit 0
    fi
  fi
fi
if [ "$1" = api ] && [ "$2" = graphql ] && [ "$3" = --hostname ] && [ "$4" = github.com ] &&
   [ "$8" = owner=owner ] && [ "\${10}" = name=repo ] && [ "\${12}" = 'expression=${head}:${CALLER}' ]; then
  printf '%s\\n' '${JSON.stringify({ data: { repository: { object: { text: CALLER_TEXT, byteSize: Buffer.byteLength(CALLER_TEXT), isBinary: false } } } })}'
  exit 0
fi
printf 'unexpected gh arguments: %s\\n' "$*" >&2
exit 1
`,
		);
		await fs.chmod(gh, 0o755);

		const replyKinds = [
			"clean",
			"context",
			"findings",
			"text-only",
			"partial-coverage",
			"incomplete",
			"missing-context",
		] as const;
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
				const responseId = `response_${index}`;
				if (kind === "context" || kind === "missing-context") {
					const args = JSON.stringify({ side: "head", path: kind === "context" ? CALLER : "missing.ts" });
					return sse(toolEvents(READ, args, responseId, `call_${index}`));
				}
				const findings =
					kind === "findings" ? [{ path: FILE, line: 1, detail: "The zero limit disables batching." }] : [];
				const result = { complete: true, findings, reviewedPaths: kind === "partial-coverage" ? [] : [FILE] };
				const json = JSON.stringify(result);
				if (kind === "text-only") return sse(textEvents(json, responseId));
				const events = toolEvents(SUBMIT, json, responseId, `call_${index}`);
				// Even valid tool arguments do not certify a completion stopped by the token limit.
				if (kind === "incomplete") {
					return sse(
						events.map(event =>
							event.type === "response.completed"
								? {
										type: "response.incomplete",
										response: {
											...(typeof event.response === "object" ? event.response : {}),
											status: "incomplete",
											incomplete_details: { reason: "max_output_tokens" },
										},
									}
								: event,
						),
					);
				}
				return sse(events);
			},
		});

		const home = temp.join("home");
		const preload = temp.join("fetch.mjs");
		// Keep the bundled route and wire model untouched; redirect only at the child process's I/O boundary.
		await Bun.write(
			preload,
			`const fetchLoopback = globalThis.fetch;
globalThis.fetch = async (input, init) => {
	const url = input instanceof Request ? input.url : String(input);
	const method = init?.method ?? (input instanceof Request ? input.method : "GET");
	if (url !== ${JSON.stringify(CODEX_URL)} || method !== "POST") {
		throw new Error("RPC fixture blocked unexpected fetch");
	}
	const request = new Request(input, init);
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
				"--no-ui",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				"--no-title",
				"--no-session",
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
		const stderr = new Response(child.stderr).text();
		const frames = readJsonl<Frame>(child.stdout, deadline);
		const receipts: Frame[] = [];
		const observe = (frame: Frame) => {
			if (frame.type === "owner_review_receipt") receipts.push(frame);
		};
		const awaitFrame = async (label: string, matches: (frame: Frame) => boolean): Promise<Frame> => {
			for (;;) {
				const { done, value } = await frames.next();
				if (done) {
					child.kill("SIGKILL");
					throw new Error(`RPC ${deadline.aborted ? "timed out" : "closed"} awaiting ${label}: ${await stderr}`);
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
			expect(providerCalls).toBe(0);

			// A pipelined review must start in the new session, not the one the switch is about to retire.
			const sessionId = crypto.randomUUID();
			const runId = crypto.randomUUID();
			for (const command of [
				{ type: "new_session", id: "switch", sessionId },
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
				data: { cancelled: false },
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
				["wrong-base", head, 3],
				["text-only", mergeBase, 4],
				["partial-coverage", mergeBase, 5],
				["incomplete-response", mergeBase, 6],
				["missing-context", mergeBase, replyKinds.length],
			] as const;
			for (const [label, base, expectedCalls] of failures) {
				const failedRun = await start(label, base);
				expect(await awaitFrame(`${label} outcome`, isOutcome)).toEqual({
					type: "owner_review_failed",
					version: 1,
					runId: failedRun,
					status: "failed",
				});
				expect(await take(`${label}-lookup`, failedRun)).toEqual({ receipt: null });
				expect(providerCalls, label).toBe(expectedCalls);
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

			expect(requests[2].input.some(item => item.output === CALLER_TEXT)).toBe(true);
			await Bun.write(limitedFiles, "");
			const truncatedRun = await start("truncated-compare");
			expect(await awaitFrame("truncated compare", isOutcome)).toMatchObject({
				type: "owner_review_failed",
				runId: truncatedRun,
				status: "failed",
			});
			expect(await take("truncated-lookup", truncatedRun)).toEqual({ receipt: null });
			expect(providerCalls).toBe(replyKinds.length);
			await child.stdin.end();
			for await (const frame of frames) observe(frame);
			expect(await untilAborted(deadline, child.exited), await stderr).toBe(0);
			expect(providerCalls).toBe(replyKinds.length);
			expect(receipts).toEqual([receipt, findingsReceipt]);
		} finally {
			child.kill("SIGKILL");
			await Promise.all([child.exited, stderr, frames.return(undefined)]);
		}
	},
	45_000,
);
