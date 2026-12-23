import type { Tool } from "@oh-my-pi/pi-ai";
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import { detectPastedSecrets } from "../../secrets/detect";
import { github } from "../../utils/github";

const MAX_FILE_BYTES = 24 * 1024;
const SOURCE_PATH = /\.(?:[cm]?[jt]sx?|rs|go|py|rb|java|kt|c|h|cc|cpp|hpp|cs|swift|sh|sql|vue|svelte|zig|kdl)$/;
const PINNED_BLOB = `query($owner: String!, $name: String!, $expression: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $expression) { ... on Blob { byteSize isBinary text } }
  }
}`;
const readParams = type({ path: "string > 0", side: "'head' | 'base'" });

export const readOwnerReviewContextTool: Tool = {
	name: "read_review_context",
	description:
		"Read one committed source file at the pinned head or merge base to establish caller and contract context.",
	parameters: readParams,
};

/** Host fetch only: a literal GitHub blob expression, never a worktree file, shell, URL or model-supplied revision. */
export async function readOwnerReviewContext(
	cwd: string,
	target: { repository: string; head: string; mergeBase: string },
	args: unknown,
	signal: AbortSignal,
): Promise<string> {
	const params = readParams(args);
	if (params instanceof type.errors) throw new Error("Review context requires a source path and head/base side.");
	const { path, side } = params;
	if (
		path.length > 512 ||
		!SOURCE_PATH.test(path) ||
		/[\x00-\x1f\x7f\\]/.test(path) ||
		path.split("/").some(segment => !segment || segment.startsWith("."))
	) {
		throw new Error("Review context requires a repository-relative source path.");
	}
	const [owner, name] = target.repository.split("/");
	const expression = `${side === "head" ? target.head : target.mergeBase}:${path}`;
	const result = await github.json<unknown>(
		cwd,
		[
			"api",
			"graphql",
			"--hostname",
			"github.com",
			"-f",
			`query=${PINNED_BLOB}`,
			"-f",
			`owner=${owner}`,
			"-f",
			`name=${name}`,
			"-f",
			`expression=${expression}`,
		],
		signal,
		{ repoProvided: true },
	);
	const data = isRecord(result) && result.data;
	const repository = isRecord(data) && data.repository;
	const blob = isRecord(repository) && repository.object;
	if (
		!isRecord(blob) ||
		blob.isBinary !== false ||
		typeof blob.text !== "string" ||
		blob.byteSize !== Buffer.byteLength(blob.text) ||
		blob.byteSize > MAX_FILE_BYTES ||
		detectPastedSecrets(blob.text).length > 0
	) {
		throw new Error("Pinned review context is missing, binary, too large, or contains protected material.");
	}
	return blob.text;
}
