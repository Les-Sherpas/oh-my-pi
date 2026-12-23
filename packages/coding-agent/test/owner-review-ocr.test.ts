import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	parseOcrDelegatePreview,
	parseOcrDelegateRules,
	prepareOcrDelegateReview,
} from "../src/modes/rpc/owner-review-ocr";

const renamed = { path: "-new.ts", status: "renamed", insertions: 0, deletions: 0 };
const modified = { path: "src/keep.ts", status: "modified", insertions: 2, deletions: 1 };
const deleted = {
	path: "removed.txt",
	status: "deleted",
	insertions: 0,
	deletions: 1,
	exclude_reason: "unsupported_ext",
};
const target = {
	repository: path.resolve("owner-review-repo"),
	head: "b".repeat(40),
	mergeBase: "a".repeat(40),
	paths: new Set([renamed.path, modified.path, deleted.path]),
};
const preview = {
	schema_version: "1",
	mode: "range",
	repository: target.repository,
	from: target.mergeBase,
	to: target.head,
	merge_base: target.mergeBase,
	total_files: 3,
	reviewable_count: 2,
	excluded_count: 1,
	total_insertions: 2,
	total_deletions: 2,
	reviewable_files: [renamed, modified],
	excluded_files: [deleted],
};
const systemGroup = { group_id: 1, source: "system", pattern: "default", files: [renamed.path], rule: "Check errors." };
const projectGroup = { group_id: 2, source: "project", pattern: "src/**/*.ts", files: [modified.path], rule: "" };

describe("pinned OpenCodeReview delegate manifests", () => {
	it("keeps rename destinations, explicit exclusions, and an explicitly empty rule", () => {
		const parsed = parseOcrDelegatePreview(preview, target);
		expect(parsed.eligiblePaths).toEqual([renamed.path, modified.path]);
		expect(parsed.excluded).toEqual([{ path: deleted.path, reason: "unsupported_ext" }]);
		expect(
			parseOcrDelegateRules({ schema_version: "1", groups: [systemGroup, projectGroup] }, parsed.eligiblePaths),
		).toEqual([
			{ paths: [renamed.path], content: "Check errors." },
			{ paths: [modified.path], content: "" },
		]);
	});

	it("preserves explicit exclusions when the complete partition has no eligible paths", () => {
		const onlyExcluded = {
			...preview,
			total_files: 1,
			reviewable_count: 0,
			total_insertions: 0,
			total_deletions: 1,
			reviewable_files: [],
		};
		expect(parseOcrDelegatePreview(onlyExcluded, { ...target, paths: new Set([deleted.path]) })).toEqual({
			eligiblePaths: [],
			excluded: [{ path: deleted.path, reason: "unsupported_ext" }],
		});
	});

	it.each([
		{ label: "a different repository", fields: { repository: path.join(target.repository, "another") } },
		{ label: "a different head", fields: { to: "c".repeat(40) } },
		{ label: "a different starting ref", fields: { from: "HEAD" } },
		{ label: "a different effective merge base", fields: { merge_base: "c".repeat(40) } },
		{ label: "workspace mode", fields: { mode: "workspace" } },
	])("rejects a preview for $label even if file membership matches", ({ fields }) => {
		expect(() => parseOcrDelegatePreview({ ...preview, ...fields }, target)).toThrow("pinned revisions");
	});

	it.each([
		{
			label: "an internally consistent but partial partition",
			fields: { reviewable_files: [modified], reviewable_count: 1, total_files: 2 },
		},
		{ label: "a path in both buckets", fields: { excluded_files: [{ ...deleted, path: renamed.path }] } },
		{ label: "the old side of a rename", fields: { reviewable_files: [{ ...renamed, path: "old.ts" }, modified] } },
		{ label: "a path alias", fields: { reviewable_files: [renamed, { ...modified, path: "src/./keep.ts" }] } },
		{ label: "a missing exclusion reason", fields: { excluded_files: [{ ...deleted, exclude_reason: undefined }] } },
		{ label: "a non-array file list", fields: { reviewable_files: null } },
		{ label: "inconsistent line counts", fields: { total_insertions: 3 } },
	])("refuses $label rather than treating it as eligible coverage", ({ fields }) => {
		expect(() => parseOcrDelegatePreview({ ...preview, ...fields }, target)).toThrow();
	});

	it.each([
		{ label: "no groups", groups: [] },
		{ label: "a missing eligible file", groups: [systemGroup] },
		{ label: "a duplicate file", groups: [systemGroup, { ...projectGroup, files: [renamed.path, modified.path] }] },
		{ label: "an excluded file", groups: [systemGroup, { ...projectGroup, files: [modified.path, deleted.path] }] },
		{ label: "omitted rule text", groups: [systemGroup, { ...projectGroup, rule: undefined }] },
	])("rejects a rules manifest with $label", ({ groups }) => {
		expect(() => parseOcrDelegateRules({ schema_version: "1", groups }, [renamed.path, modified.path])).toThrow();
	});
});

describe("OpenCodeReview executable admission", () => {
	it("requires an absolute configured executable and refuses missing or unpinned binaries", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-owner-review-ocr-test-"));
		const original = process.env.OMP_OWNER_REVIEW_OCR;
		const run = () =>
			prepareOcrDelegateReview(dir, target.head, target.mergeBase, target.paths, new AbortController().signal);
		try {
			delete process.env.OMP_OWNER_REVIEW_OCR;
			await expect(run()).rejects.toThrow("Set OMP_OWNER_REVIEW_OCR");
			process.env.OMP_OWNER_REVIEW_OCR = "ocr";
			await expect(run()).rejects.toThrow("absolute path");
			const executable = path.join(dir, process.platform === "win32" ? "ocr.exe" : "ocr");
			process.env.OMP_OWNER_REVIEW_OCR = executable;
			await expect(run()).rejects.toThrow("unavailable");
			await Bun.write(executable, "Not the pinned executable.\n");
			if (process.platform !== "win32") await fs.chmod(executable, 0o500);
			await expect(run()).rejects.toThrow("does not match the pinned");
		} finally {
			if (original === undefined) delete process.env.OMP_OWNER_REVIEW_OCR;
			else process.env.OMP_OWNER_REVIEW_OCR = original;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});
