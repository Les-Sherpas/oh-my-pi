import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { readJsonl, TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import { sse, toolEvents } from "../../ai/test/fixtures/openai-responses-server";
import { commitFiles, git, initRepo } from "./helpers/tcodingagen38";

const MODEL = "loopback-model";
const SUBMIT = "submit_review";
const FILE = "limits.ts";

type Frame = Record<string, unknown>;
const completionRequest = type({
	messages: type({ role: "string", content: "string" }).array(),
	tools: type({ function: { name: "string" } }).array(),
});
type CompletionRequest = typeof completionRequest.infer;

const codexReviewRequest = type({
	model: "string",
	input: type({ "role?": "string", "content?": type({ "text?": "string" }).array() }).array(),
	reasoning: { effort: "string" },
	tools: type({ name: "string" }).array(),
});
type CodexReviewRequest = typeof codexReviewRequest.infer;

const ocrBinary = Bun.env.OCR_SMOKE_BINARY;
const methods = ocrBinary ? (["omp-review", "ocr-delegate"] as const) : (["omp-review"] as const);

// The metadata fixture is a POSIX gh executable on PATH.
test.skipIf(process.platform === "win32").each(methods)(
	"%s receipts over real RPC stdio",
	async method => {
		const isOcr = method === "ocr-delegate";
		const provider = isOcr ? "openai-codex" : "loopback";
		const model = isOcr ? "gpt-6.2-sol" : MODEL;
		await using temp = await TempDir.create("omp-rpc-owner-review-");
		const cwd = temp.join("checkout");
		await fs.mkdir(cwd);
		await initRepo(cwd);
		await commitFiles(cwd, { [FILE]: "export const batchLimit = 3;\n" }, "base");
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
		const gh = temp.join("bin", "gh");
		await Bun.write(
			gh,
			`#!/bin/sh
if [ "$1" = api ] && [ "$2" = --hostname ] && [ "$3" = github.com ]; then
  if [ "$#" -eq 4 ] && [ "$4" = /repos/owner/repo/pulls/1 ]; then
    printf '%s\\n' '${JSON.stringify(metadata)}'
    exit 0
  fi
  if [ "$#" -eq 6 ] && [ "$4" = '${compare}' ]; then
    if [ "$5" = --jq ] && [ "$6" = '{mergeBase: .merge_base_commit.sha, paths: [.files[].filename]}' ]; then
      printf '%s\\n' '${JSON.stringify({ mergeBase, paths: [FILE] })}'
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
printf 'unexpected gh arguments: %s\\n' "$*" >&2
exit 1
`,
		);
		await fs.chmod(gh, 0o755);

		const replies = [
			{
				finishReason: "tool_calls",
				findings: [{ path: FILE, line: 1, detail: "The zero limit disables batching." }],
			},
			{ finishReason: "stop", content: '{"complete":true,"findings":[]}' },
			// Even valid tool arguments do not certify a completion stopped by the token limit.
			{ finishReason: "length", findings: [] },
		] as const;
		const requests: CompletionRequest[] = [];
		const codexRequests: CodexReviewRequest[] = [];
		using server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const endpoint = new URL(request.url).pathname;
				if (isOcr && request.method === "POST" && endpoint.endsWith("/codex/responses")) {
					const body = codexReviewRequest.assert(await request.json());
					const index = codexRequests.push(body);
					const reviewedPaths = index === 2 ? [] : [FILE];
					const result = { complete: true, findings: [], reviewedPaths };
					const events = toolEvents(SUBMIT, JSON.stringify(result), `response_${index}`, `call_${index}`);
					if (index === 3) {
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
				}
				if (request.method !== "POST" || endpoint !== "/v1/chat/completions") {
					return new Response("Unexpected provider endpoint", { status: 404 });
				}
				const body = completionRequest.assert(await request.json());
				const reply = replies[requests.push(body) - 1];
				if (!reply) return new Response("Unexpected completion request", { status: 400 });
				const result =
					"content" in reply
						? { content: reply.content }
						: {
								tool_calls: [
									{
										index: 0,
										id: "call_review",
										type: "function",
										function: {
											name: SUBMIT,
											arguments: JSON.stringify({ complete: true, findings: reply.findings }),
										},
									},
								],
							};
				const chunk = {
					id: "chunk",
					object: "chat.completion.chunk",
					created: 1,
					model: MODEL,
					choices: [{ index: 0, delta: { role: "assistant", ...result }, finish_reason: reply.finishReason }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		});

		const home = temp.join("home");
		const agentDir = path.join(home, ".omp", "agent");
		await Bun.write(
			path.join(agentDir, "models.yml"),
			JSON.stringify({
				providers: isOcr
					? { "openai-codex": { baseUrl: server.url.origin, apiKey: "test-loopback-key" } }
					: {
							loopback: {
								baseUrl: `${server.url.origin}/v1`,
								api: "openai-completions",
								auth: "none",
								models: [{ id: model, reasoning: false, contextWindow: 128_000 }],
							},
						},
			}),
		);
		const deadline = AbortSignal.timeout(30_000);
		const child = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "../src/cli.ts"),
				"--mode",
				"rpc",
				"--no-ui",
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-lsp",
				"--no-title",
				"--no-session",
				"--provider",
				provider,
				"--model",
				model,
			],
			{
				cwd,
				env: {
					HOME: home,
					PATH: [temp.join("bin"), Bun.env.PATH].filter(Boolean).join(path.delimiter),
					XDG_CONFIG_HOME: home,
					XDG_DATA_HOME: home,
					XDG_CACHE_HOME: home,
					PI_CODING_AGENT_DIR: agentDir,
					OMP_DAEMON_DIR: temp.join("daemon"),
					OMP_OWNER_REVIEW_OCR: isOcr ? ocrBinary : undefined,
					GIT_CONFIG_GLOBAL: "/dev/null",
					GIT_CONFIG_SYSTEM: "/dev/null",
					AWS_EC2_METADATA_DISABLED: "true",
					NO_COLOR: "1",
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
		const request = async (fields: Frame & { id: string; type: string }): Promise<unknown> => {
			child.stdin.write(`${JSON.stringify(fields)}\n`);
			await child.stdin.flush();
			const reply = await awaitFrame(fields.id, frame => frame.type === "response" && frame.id === fields.id);
			expect(reply).toMatchObject({ command: fields.type, success: true });
			return reply.data;
		};
		const target = { repository: "owner/repo", pullRequest: 1, head, mergeBase, method };
		const start = async (id: string, base = mergeBase): Promise<string> => {
			const runId = crypto.randomUUID();
			expect(await request({ type: "owner_review", id, runId, ...target, mergeBase: base })).toEqual({ runId });
			return runId;
		};
		const take = (id: string, runId: string) => request({ type: "take_owner_review_receipt", id, runId });
		const isOutcome = (frame: Frame) => frame.type === "owner_review_receipt" || frame.type === "owner_review_failed";

		try {
			expect(await awaitFrame("ready", frame => frame.type === "ready")).toMatchObject({
				protocolVersion: 1,
				ownerReviewReceiptVersion: 1,
			});
			// A pipelined review must start in the new session, not the one the switch is about to retire.
			const sessionId = crypto.randomUUID();
			const runId = crypto.randomUUID();
			for (const command of [
				{ type: "new_session", id: "switch", sessionId },
				{ type: "owner_review", id: "review", runId, ...target },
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
			const receipt = await awaitFrame("review outcome", isOutcome);
			expect(receipt).toMatchObject({
				type: "owner_review_receipt",
				version: 1,
				runId,
				...target,
				verdict: isOcr ? "clean" : "findings",
				openFindings: isOcr ? 0 : 1,
				sessionId,
				startedAt: expect.any(String),
				completedAt: expect.any(String),
				summary: expect.any(String),
			});
			expect(await take("first-lookup", runId)).toEqual({ receipt });
			expect(await take("second-lookup", runId)).toEqual({ receipt });

			const failures = isOcr
				? ([
						["wrong-base", head, 1],
						["partial-coverage", mergeBase, 2],
						["incomplete-response", mergeBase, 3],
					] as const)
				: ([
						["wrong-base", head, 1],
						["text-only", mergeBase, 2],
						["truncated-completion", mergeBase, 3],
					] as const);
			for (const [label, base, expectedCalls] of failures) {
				const failedRun = await start(label, base);
				expect(await awaitFrame(`${label} outcome`, isOutcome)).toEqual({
					type: "owner_review_failed",
					version: 1,
					runId: failedRun,
					status: "failed",
				});
				expect(await take(`${label}-lookup`, failedRun)).toEqual({ receipt: null });
				expect(isOcr ? codexRequests : requests, label).toHaveLength(expectedCalls);
			}
			for (const { messages, tools } of requests) {
				expect(
					messages.filter(message => message.role === "user").map(message => message.content.trimEnd()),
				).toEqual([patch]);
				expect(tools.map(tool => tool.function.name)).toEqual([SUBMIT]);
			}

			for (const { input, model, tools, reasoning } of codexRequests) {
				expect(model).toBe("gpt-6.2-sol");
				expect(reasoning.effort).toBe("high");
				expect(tools.map(tool => tool.name)).toEqual([SUBMIT]);
				const parts = input.filter(item => item.role === "user").flatMap(item => item.content ?? []);
				expect(parts.at(-1)?.text?.trimEnd()).toBe(patch);
				expect(JSON.parse(parts.at(0)?.text ?? "")).toMatchObject({ eligiblePaths: [FILE] });
			}

			await child.stdin.end();
			for await (const frame of frames) observe(frame);
			expect(await untilAborted(deadline, child.exited), await stderr).toBe(0);
			expect(receipts).toEqual([receipt]);
		} finally {
			child.kill("SIGKILL");
			await Promise.all([child.exited, stderr, frames.return(undefined)]);
		}
	},
	45_000,
);
