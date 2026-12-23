import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { isRecord } from "@oh-my-pi/pi-utils";
import { abortableSource, untilAborted } from "@oh-my-pi/pi-utils/abortable";

// Official standalone assets, not npm wrappers: https://github.com/alibaba/open-code-review/releases/tag/v1.15.0
const RELEASE = "v1.15.0";
const ASSETS: Readonly<Record<string, { bytes: number; sha256: string }>> = {
	"darwin-x64": { bytes: 64613104, sha256: "b63359adc0ae7969a1b55ee3628eadb24e5f1e2d983016f27cedb6b87d7edc89" },
	"darwin-arm64": { bytes: 61315218, sha256: "f4334a73cae9d9566c57054183138cda09b9e05d7b49958fbd72345fb2402e1d" },
	"linux-x64": { bytes: 62759074, sha256: "3a8f171bc8527a73a24cb2ecdf14561c85d6125990f7ec3af8e86a2557763e6c" },
	"linux-arm64": { bytes: 59048098, sha256: "efdf1d0817a3178deeadf1b4068ff3a29e9140a0cee00ac24ee69f868592b6dd" },
	"win32-x64": { bytes: 64325120, sha256: "63c77f9ef1b880cff5f5eefb1d5849f99d6b045cd9f71cb8f2b6d5dad77a9b69" },
	"win32-arm64": { bytes: 59847168, sha256: "714d6b674d3358083808c562fe421192df46af716d31b0b8b8af502f580260d6" },
};
const SHA = /^[a-f\d]{40}$/;
const COMMAND_TIMEOUT_MS = 20_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
// Leave room for quoting within Windows' argv limit; Unix allows the full patch budget.
const MAX_RULE_PATH_BYTES = (process.platform === "win32" ? 12 : 192) * 1024;
const FILE_STATUSES = ["added", "modified", "deleted", "renamed", "binary"];
const EXCLUDE_REASONS = [
	"user_exclude",
	"unsupported_ext",
	"default_path",
	"secret_exclude",
	"provider_directory",
	"gitignore",
	"deleted",
	"binary",
	"too_large",
	"snapshot_size_limit",
];

interface OcrPreview {
	eligiblePaths: readonly string[];
	excluded: readonly { path: string; reason: string }[];
}

interface OcrRule {
	paths: readonly string[];
	content: string;
}

export interface OcrDelegateReview extends OcrPreview {
	rules: readonly OcrRule[];
}

interface OcrTarget {
	repository: string;
	head: string;
	mergeBase: string;
	paths: ReadonlySet<string>;
}

interface OcrExecutable {
	file: string;
	env: Record<string, string | undefined>;
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate the pinned delegate schema and its exact partition of the native patch. */
export function parseOcrDelegatePreview(value: unknown, target: OcrTarget): OcrPreview {
	if (
		!isRecord(value) ||
		value.schema_version !== "1" ||
		value.mode !== "range" ||
		value.from !== target.mergeBase ||
		value.merge_base !== target.mergeBase ||
		value.to !== target.head ||
		value.commit !== undefined ||
		value.background !== undefined ||
		typeof value.repository !== "string" ||
		!path.isAbsolute(value.repository) ||
		path.relative(target.repository, value.repository) !== ""
	) {
		throw new Error("OpenCodeReview preview does not identify the requested repository and pinned revisions.");
	}
	if (
		!Array.isArray(value.reviewable_files) ||
		!Array.isArray(value.excluded_files) ||
		value.total_files !== target.paths.size ||
		value.reviewable_count !== value.reviewable_files.length ||
		value.excluded_count !== value.excluded_files.length ||
		value.total_files !== value.reviewable_files.length + value.excluded_files.length
	) {
		throw new Error("OpenCodeReview preview does not partition the pinned patch files.");
	}

	const seen = new Set<string>();
	let insertions = 0;
	let deletions = 0;
	const checkFile = (entry: unknown, eligible: boolean) => {
		if (
			!isRecord(entry) ||
			typeof entry.path !== "string" ||
			!target.paths.has(entry.path) ||
			seen.has(entry.path) ||
			typeof entry.status !== "string" ||
			!FILE_STATUSES.includes(entry.status) ||
			!isCount(entry.insertions) ||
			!isCount(entry.deletions) ||
			(eligible && (entry.status === "binary" || entry.status === "deleted"))
		) {
			throw new Error("OpenCodeReview preview contains an invalid, duplicate, or unexpected file record.");
		}
		seen.add(entry.path);
		insertions += entry.insertions;
		deletions += entry.deletions;
		return { file: entry.path, reason: entry.exclude_reason };
	};

	// OCR and the native patch use destination paths for renames and source paths
	// for deletions. Compare identities verbatim: never normalize aliases or case.
	const eligiblePaths = value.reviewable_files.map((entry: unknown) => {
		const { file, reason } = checkFile(entry, true);
		if (reason !== undefined) throw new Error("OpenCodeReview preview marks an eligible file as excluded.");
		return file;
	});
	const excluded = value.excluded_files.map((entry: unknown) => {
		const { file, reason } = checkFile(entry, false);
		if (typeof reason !== "string" || !EXCLUDE_REASONS.includes(reason)) {
			throw new Error("OpenCodeReview preview omits a valid exclusion reason.");
		}
		return { path: file, reason };
	});
	if (
		!Number.isSafeInteger(insertions) ||
		!Number.isSafeInteger(deletions) ||
		value.total_insertions !== insertions ||
		value.total_deletions !== deletions
	) {
		throw new Error("OpenCodeReview preview file statistics disagree with its totals.");
	}
	return { eligiblePaths, excluded };
}

/** The rule response has no refs of its own; its exact file membership must match the pinned preview. */
export function parseOcrDelegateRules(value: unknown, eligiblePaths: readonly string[]): readonly OcrRule[] {
	if (!isRecord(value) || value.schema_version !== "1" || !Array.isArray(value.groups)) {
		throw new Error("OpenCodeReview returned an invalid delegate rules manifest.");
	}
	const remaining = new Set(eligiblePaths);
	const rules = value.groups.map((group: unknown, index: number) => {
		if (
			!isRecord(group) ||
			group.group_id !== index + 1 ||
			(group.source !== "system" && group.source !== "project") ||
			typeof group.pattern !== "string" ||
			!group.pattern ||
			typeof group.rule !== "string" ||
			!Array.isArray(group.files) ||
			group.files.length === 0
		) {
			throw new Error("OpenCodeReview returned an invalid delegate rule group.");
		}
		const paths = group.files.map((file: unknown) => {
			if (typeof file !== "string" || !remaining.delete(file)) {
				throw new Error("OpenCodeReview returned duplicate or unexpected files in its rule groups.");
			}
			return file;
		});
		// v1 always emits a string, even when the resolved rule text is empty.
		return { paths, content: group.rule };
	});
	if (remaining.size > 0) throw new Error("OpenCodeReview omitted rules for eligible files.");
	return rules;
}

async function runDelegate(
	executable: OcrExecutable,
	cwd: string,
	subcommand: "preview" | "rule",
	args: readonly string[],
	signal: AbortSignal,
): Promise<unknown> {
	signal.throwIfAborted();
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(COMMAND_TIMEOUT_MS)]);
	const child = Bun.spawn([executable.file, "delegate", subcommand, "--format", "json", ...args], {
		cwd,
		env: executable.env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		windowsHide: true,
	});
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		for await (const chunk of abortableSource(child.stdout, deadline)) {
			size += chunk.byteLength;
			if (size > MAX_JSON_BYTES) throw new Error(`OpenCodeReview delegate ${subcommand} exceeded its output limit.`);
			chunks.push(chunk);
		}
		if ((await untilAborted(deadline, child.exited)) !== 0) {
			throw new Error(`OpenCodeReview delegate ${subcommand} failed.`);
		}
		deadline.throwIfAborted();
		try {
			return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
		} catch {
			throw new Error(`OpenCodeReview delegate ${subcommand} returned invalid JSON.`);
		}
	} catch (error) {
		signal.throwIfAborted();
		if (deadline.aborted) throw new Error(`OpenCodeReview delegate ${subcommand} timed out.`);
		throw error;
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await child.exited;
	}
}

async function stageExecutable(source: string, dir: string, signal: AbortSignal): Promise<OcrExecutable> {
	const asset = ASSETS[`${process.platform}-${process.arch}`];
	if (!asset) throw new Error(`No pinned OpenCodeReview ${RELEASE} release for this platform.`);
	const stat = await fs.stat(source).catch(() => undefined);
	if (!stat?.isFile()) throw new Error("The executable configured by OMP_OWNER_REVIEW_OCR is unavailable.");
	if (stat.size !== asset.bytes) throw new Error(`OMP_OWNER_REVIEW_OCR does not match the pinned ${RELEASE} asset.`);

	// Pin the actual bytes run by both subprocesses, not an operator path that
	// could be replaced between verification and either launch.
	const windows = process.platform === "win32";
	const file = path.join(dir, windows ? "opencodereview.exe" : "opencodereview");
	try {
		await fs.access(source, fs.constants.X_OK);
	} catch {
		throw new Error("The executable configured by OMP_OWNER_REVIEW_OCR is unavailable.");
	}
	await fs.copyFile(source, file, fs.constants.COPYFILE_FICLONE);
	const hasher = new Bun.CryptoHasher("sha256");
	let bytes = 0;
	for await (const chunk of abortableSource(Bun.file(file).stream(), signal)) {
		bytes += chunk.byteLength;
		if (bytes > asset.bytes) break;
		hasher.update(chunk);
	}
	if (bytes !== asset.bytes || hasher.digest("hex") !== asset.sha256) {
		throw new Error(`OMP_OWNER_REVIEW_OCR does not match the pinned ${RELEASE} asset.`);
	}
	if (!windows) await fs.chmod(file, 0o500);

	// OCR discovers Git on the trusted host PATH. Never pass credentials, Git
	// overrides, or OCR config from the caller to the standalone process.
	return {
		file,
		env: {
			PATH: process.env.PATH?.split(path.delimiter).filter(path.isAbsolute).join(path.delimiter) ?? "",
			HOME: dir,
			...(windows && {
				USERPROFILE: dir,
				SystemRoot: process.env.SystemRoot,
				NoDefaultCurrentDirectoryInExePath: "1",
			}),
			OCR_HOME: dir,
			OCR_ENABLE_TELEMETRY: "0",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ATTR_NOSYSTEM: "1",
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_NO_LAZY_FETCH: "1",
			GIT_ALLOW_PROTOCOL: "",
			GIT_TERMINAL_PROMPT: "0",
			GIT_OPTIONAL_LOCKS: "0",
			LC_ALL: "C",
		},
	};
}

/** OCR selects files and supplies advisory rule text. Neither response proves review coverage. */
export async function prepareOcrDelegateReview(
	cwd: string,
	head: string,
	mergeBase: string,
	paths: ReadonlySet<string>,
	signal: AbortSignal,
): Promise<OcrDelegateReview> {
	signal.throwIfAborted();
	if (!SHA.test(head) || !SHA.test(mergeBase)) throw new Error("OpenCodeReview requires full pinned revisions.");
	for (const file of paths) {
		if (file.includes("\0") || file.split("/").some(part => !part || part === "." || part === "..")) {
			throw new Error("OpenCodeReview requires exact repository-relative patch paths.");
		}
	}
	const source = process.env.OMP_OWNER_REVIEW_OCR;
	if (!source || !path.isAbsolute(source)) {
		throw new Error(
			`Set OMP_OWNER_REVIEW_OCR to the absolute path of the official OpenCodeReview ${RELEASE} executable.`,
		);
	}
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-owner-review-ocr-"));
	try {
		const executable = await stageExecutable(source, scratch, signal);
		const info = vcs.gitInfo(cwd);
		if (!info) throw new Error("OpenCodeReview requires the Git checkout containing the pinned revisions.");
		const repository = await fs.realpath(info.repoRoot);
		const refs = ["--from", mergeBase, "--to", head];
		const preview = parseOcrDelegatePreview(await runDelegate(executable, repository, "preview", refs, signal), {
			repository,
			head,
			mergeBase,
			paths,
		});
		const { eligiblePaths } = preview;
		if (eligiblePaths.length === 0) return { ...preview, rules: [] };
		let argumentBytes = 0;
		for (const file of eligiblePaths) argumentBytes += Buffer.byteLength(file) + 1;
		if (argumentBytes > MAX_RULE_PATH_BYTES) {
			throw new Error("OpenCodeReview delegate rule exceeded its path argument limit.");
		}
		// Repository-local rule.json and referenced text can come from the mutable
		// checkout in this release. Return resolved text as advisory data only.
		const rules = parseOcrDelegateRules(
			await runDelegate(executable, repository, "rule", [...refs, "--", ...eligiblePaths], signal),
			eligiblePaths,
		);
		return { ...preview, rules };
	} finally {
		await fs.rm(scratch, { recursive: true, force: true });
	}
}
