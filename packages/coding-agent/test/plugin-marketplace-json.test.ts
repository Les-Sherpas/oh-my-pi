/**
 * Contract test for the marketplace `--json` outputs of `omp plugin` against
 * `src/cli/plugin-marketplace.schema.json`.
 *
 * Runs the real CLI in a scratch HOME against a local marketplace directory, validates every
 * document against the schema, and pins the schema's shape to a digest per `schemaVersion`: a shape
 * change fails until `schemaVersion` is bumped and the new digest recorded. A second scratch HOME
 * pins the text output (no `--json`) of the same commands.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fromJsonSchema } from "@oh-my-pi/omptype";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import schema from "../src/cli/plugin-marketplace.schema.json" with { type: "json" };

/** Digest of the schema's shape (documentation strings stripped) for each released `schemaVersion`; never edit a released row. */
const SHAPE_DIGESTS: Record<number, string> = {
	1: "de3fa76642e00d766abb4f32265af21c090bb25779d9cb90a250ab5f2899ee9f",
};

const DOC_KEYWORDS = new Set(["description", "title", "$comment"]);

function canonicalShape(node: unknown): string {
	if (Array.isArray(node)) return `[${node.map(canonicalShape).join(",")}]`;
	if (node === null || typeof node !== "object") return JSON.stringify(node);
	const entries = Object.entries(node)
		.filter(([key, value]) => !(DOC_KEYWORDS.has(key) && typeof value === "string"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${canonicalShape(value)}`).join(",")}}`;
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");
const validate = fromJsonSchema(schema);

interface Sandbox {
	root: string;
	home: string;
	project: string;
	market: string;
}

interface Run {
	code: number;
	stdout: string;
	stderr: string;
}

async function writeCatalog(market: string, name: string, version: string, runtimeName = "hello"): Promise<void> {
	await Bun.write(
		path.join(market, ".claude-plugin", "marketplace.json"),
		JSON.stringify({
			name,
			owner: { name: "Fixture" },
			plugins: [{ name: "hello", source: "./plugins/hello", version, description: "Says hello" }],
		}),
	);
	await Bun.write(
		path.join(market, "plugins", "hello", "package.json"),
		JSON.stringify({ name: runtimeName, version, omp: { extensions: ["./ext"] } }),
	);
}

async function createSandbox(prefix: string, marketName = "fixture-market", runtimeName = "hello"): Promise<Sandbox> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	const sandbox = {
		root,
		home: path.join(root, "home"),
		project: path.join(root, "project"),
		market: path.join(root, marketName),
	};
	await fs.mkdir(path.join(sandbox.project, ".git"), { recursive: true });
	await writeCatalog(sandbox.market, marketName, "1.0.0", runtimeName);
	return sandbox;
}

async function omp(sandbox: Sandbox, ...args: string[]): Promise<Run> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: sandbox.home };
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
		delete env[key];
	}
	const proc = Bun.spawn([process.execPath, CLI, "plugin", ...args], {
		cwd: sandbox.project,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { code, stdout, stderr };
}

interface Doc {
	schemaVersion: number;
	command: string;
	ok: boolean;
	[key: string]: unknown;
}

/** Runs `omp plugin <args> --json`, checks the exit code matches `ok`, and validates the document. */
async function ompJson(sandbox: Sandbox, ...args: string[]): Promise<Doc> {
	const run = await omp(sandbox, ...args, "--json");
	const doc = JSON.parse(run.stdout) as Doc;
	expect(validate.allows(doc), JSON.stringify(doc, null, 2)).toBe(true);
	expect(run.code, run.stdout + run.stderr).toBe(doc.ok ? 0 : 1);
	expect(doc.schemaVersion).toBe(schema.$defs.SchemaVersion.const);
	return doc;
}

function errorCode(doc: Doc): string {
	expect(doc.ok).toBe(false);
	return (doc.error as { code: string }).code;
}

describe("schema", () => {
	test("shape matches the digest recorded for its schemaVersion", () => {
		const version = schema.$defs.SchemaVersion.const;
		const digest = new Bun.CryptoHasher("sha256").update(canonicalShape(schema)).digest("hex");
		expect(
			SHAPE_DIGESTS[version],
			"plugin-marketplace.schema.json changed shape: bump schemaVersion and record its digest in SHAPE_DIGESTS",
		).toBe(digest);
	});

	test("rejects a document with an added, a missing and a retyped field", () => {
		const good = {
			schemaVersion: 1,
			command: "marketplace remove",
			ok: true,
			removed: "fixture-market",
		};
		expect(validate.allows(good)).toBe(true);
		expect(validate.allows({ ...good, extra: 1 })).toBe(false);
		expect(validate.allows({ schemaVersion: 1, command: "marketplace remove", ok: true })).toBe(false);
		expect(validate.allows({ ...good, removed: 3 })).toBe(false);
		expect(validate.allows({ ...good, schemaVersion: 2 })).toBe(false);
	});
});

describe("omp plugin marketplace commands --json", () => {
	let sandbox: Sandbox;
	let other: Sandbox;

	beforeAll(async () => {
		sandbox = await createSandbox("omp-plugin-mkt-json-");
		other = await createSandbox("omp-plugin-mkt-json-other-", "other-market", "hello-other");
	}, 60_000);

	afterAll(async () => {
		await removeWithRetries(sandbox.root);
		await removeWithRetries(other.root);
	});

	test("list is empty before any marketplace is added", async () => {
		const doc = await ompJson(sandbox, "marketplace", "list");
		expect(doc).toMatchObject({ command: "marketplace list", ok: true, marketplaces: [] });
	});

	test("add reports the marketplace with its plugin count; a duplicate fails with a code", async () => {
		const doc = await ompJson(sandbox, "marketplace", "add", sandbox.market);
		expect(doc).toMatchObject({
			command: "marketplace add",
			ok: true,
			marketplace: { name: "fixture-market", source: sandbox.market, sourceType: "local", pluginCount: 1 },
		});
		expect(errorCode(await ompJson(sandbox, "marketplace", "add", sandbox.market))).toBe(
			"MARKETPLACE_ALREADY_EXISTS",
		);
		expect(errorCode(await ompJson(sandbox, "marketplace", "add", path.join(sandbox.root, "missing")))).toBe(
			"MARKETPLACE_SOURCE_UNAVAILABLE",
		);
		expect(errorCode(await ompJson(sandbox, "marketplace", "add"))).toBe("INVALID_ARGUMENT");
		expect(errorCode(await ompJson(sandbox, "marketplace", "add", sandbox.market, "--dry-run"))).toBe(
			"INVALID_ARGUMENT",
		);
		expect(errorCode(await ompJson(sandbox, "marketplace", "frobnicate"))).toBe("INVALID_ARGUMENT");
	});

	test("list and discover report the added marketplace", async () => {
		const list = await ompJson(sandbox, "marketplace", "list");
		expect(list.marketplaces).toMatchObject([{ name: "fixture-market", pluginCount: 1 }]);
		const expected = [{ name: "hello", marketplace: "fixture-market", version: "1.0.0", description: "Says hello" }];
		expect(await ompJson(sandbox, "discover", "fixture-market")).toMatchObject({
			marketplace: "fixture-market",
			plugins: expected,
		});
		expect(await ompJson(sandbox, "discover")).toMatchObject({ marketplace: null, plugins: expected });
		expect(errorCode(await ompJson(sandbox, "discover", "nope"))).toBe("MARKETPLACE_NOT_FOUND");
	});

	test("install --dry-run plans the install, install performs it, a repeat fails", async () => {
		expect(await ompJson(sandbox, "install", "hello@fixture-market", "--dry-run")).toMatchObject({
			command: "install",
			dryRun: true,
			plugin: "hello@fixture-market",
			marketplace: "fixture-market",
			scope: "user",
			from: null,
			to: "1.0.0",
			installPath: null,
		});
		const installed = await ompJson(sandbox, "install", "hello@fixture-market");
		expect(installed).toMatchObject({ dryRun: false, scope: "user", from: null, to: "1.0.0" });
		expect(typeof installed.installPath).toBe("string");
		expect(errorCode(await ompJson(sandbox, "install", "hello@fixture-market"))).toBe("PLUGIN_ALREADY_INSTALLED");
		expect(errorCode(await ompJson(sandbox, "install", "ghost@fixture-market"))).toBe("PLUGIN_NOT_FOUND");
	});

	test("update reports catalog changes; upgrade plans then applies them", async () => {
		await writeCatalog(sandbox.market, "fixture-market", "2.0.0");
		const update = await ompJson(sandbox, "marketplace", "update", "fixture-market");
		expect(update.results).toEqual([
			{
				name: "fixture-market",
				status: "updated",
				changes: { added: [], removed: [], updated: [{ name: "hello", from: "1.0.0", to: "2.0.0" }] },
				error: null,
			},
		]);
		const plan = { plugin: "hello@fixture-market", scope: "user", from: "1.0.0", to: "2.0.0", change: "upgrade" };
		expect(await ompJson(sandbox, "upgrade", "--dry-run")).toMatchObject({ dryRun: true, upgrades: [plan] });
		expect(await ompJson(sandbox, "upgrade", "hello@fixture-market", "--dry-run")).toMatchObject({
			dryRun: true,
			upgrades: [plan],
		});
		const applied = await ompJson(sandbox, "upgrade", "hello@fixture-market");
		expect(applied).toMatchObject({ dryRun: false, upgrades: [plan] });
		expect(errorCode(await ompJson(sandbox, "upgrade", "ghost@fixture-market"))).toBe("PLUGIN_NOT_INSTALLED");
	});

	test("update of an unknown or renamed marketplace fails per marketplace", async () => {
		const unknown = await ompJson(sandbox, "marketplace", "update", "nope");
		expect(unknown).toMatchObject({ ok: false, results: [{ name: "nope", status: "failed", changes: null }] });
		expect((unknown.results as { error: { code: string } }[])[0].error.code).toBe("MARKETPLACE_NOT_FOUND");

		await writeCatalog(sandbox.market, "renamed-market", "2.0.0");
		const renamed = await ompJson(sandbox, "marketplace", "update");
		expect((renamed.results as { error: { code: string } }[])[0].error.code).toBe("MARKETPLACE_RENAMED");
		await writeCatalog(sandbox.market, "fixture-market", "2.0.0");
	});

	test("scope and marketplace ambiguity are reported with their codes", async () => {
		expect(await ompJson(sandbox, "install", "hello@fixture-market", "--scope", "project")).toMatchObject({
			ok: true,
		});
		expect(errorCode(await ompJson(sandbox, "uninstall", "hello@fixture-market"))).toBe("SCOPE_AMBIGUOUS");
		const across = await ompJson(sandbox, "upgrade", "hello@fixture-market", "--dry-run");
		expect((across.upgrades as { scope: string }[]).map(row => row.scope)).toEqual(["project", "user"]);

		await ompJson(sandbox, "marketplace", "add", other.market);
		expect(await ompJson(sandbox, "install", "hello@other-market")).toMatchObject({ ok: true });
		expect(errorCode(await ompJson(sandbox, "uninstall", "hello"))).toBe("PLUGIN_AMBIGUOUS");
		expect(errorCode(await ompJson(sandbox, "upgrade", "hello"))).toBe("PLUGIN_AMBIGUOUS");
	});

	test("uninstall --dry-run lists what it would remove, uninstall removes it", async () => {
		const target = ["hello@fixture-market", "--scope", "project"];
		expect(await ompJson(sandbox, "uninstall", ...target, "--dry-run")).toMatchObject({
			command: "uninstall",
			dryRun: true,
			plugin: "hello@fixture-market",
			removed: [{ scope: "project", version: "2.0.0" }],
		});
		expect(await ompJson(sandbox, "uninstall", ...target)).toMatchObject({
			dryRun: false,
			removed: [{ scope: "project", version: "2.0.0" }],
		});
		expect(await ompJson(sandbox, "uninstall", "hello@fixture-market")).toMatchObject({
			removed: [{ scope: "user", version: "2.0.0" }],
		});
		expect(errorCode(await ompJson(sandbox, "upgrade", "hello@fixture-market"))).toBe("PLUGIN_NOT_INSTALLED");
	});

	test("remove deletes a marketplace; an unknown one fails with a code", async () => {
		expect(await ompJson(sandbox, "marketplace", "remove", "fixture-market")).toMatchObject({
			command: "marketplace remove",
			removed: "fixture-market",
		});
		expect(errorCode(await ompJson(sandbox, "marketplace", "remove", "fixture-market"))).toBe(
			"MARKETPLACE_NOT_FOUND",
		);
	});
});

describe("omp plugin marketplace commands without --json", () => {
	let sandbox: Sandbox;

	beforeAll(async () => {
		sandbox = await createSandbox("omp-plugin-mkt-text-");
	}, 60_000);

	afterAll(async () => {
		await removeWithRetries(sandbox.root);
	});

	test("text output is unchanged", async () => {
		const steps: [string[], string][] = [
			[["marketplace", "list"], "No marketplaces configured\n\nAdd one with: omp plugin marketplace add <source>\n"],
			[["marketplace", "add", sandbox.market], `✓ Added marketplace: ${sandbox.market}\n`],
			[["marketplace", "list"], `Configured Marketplaces:\n\n  fixture-market  ${sandbox.market}\n`],
			[["discover"], "Available Plugins:\n\n  hello@1.0.0\n    Says hello\n"],
			[["discover", "fixture-market"], "Available Plugins (fixture-market):\n\n  hello@1.0.0\n    Says hello\n"],
			[["marketplace", "update"], "✓ Updated 1 marketplace(s)\n"],
			[["marketplace", "update", "fixture-market"], "✓ Updated marketplace: fixture-market\n"],
			[["install", "hello@fixture-market", "--dry-run"], "[dry-run] Would install hello@fixture-market\n"],
			[["install", "hello@fixture-market"], "✓ Installed hello from fixture-market (1.0.0)\n"],
			[
				["upgrade", "hello@fixture-market", "--dry-run"],
				"[dry-run] Would reinstall hello@fixture-market (user): 1.0.0 -> 1.0.0\n",
			],
			[["upgrade", "--dry-run"], "[dry-run] All marketplace plugins are up to date\n"],
			[["upgrade", "hello@fixture-market"], "Upgraded hello@fixture-market (user) to 1.0.0\n"],
			[["uninstall", "hello@fixture-market", "--dry-run"], "[dry-run] Would uninstall hello@fixture-market\n"],
			[["uninstall", "hello@fixture-market"], "✓ Uninstalled hello@fixture-market\n"],
			[["marketplace", "remove", "fixture-market"], "✓ Removed marketplace: fixture-market\n"],
		];
		for (const [args, expected] of steps) {
			const run = await omp(sandbox, ...args);
			// status.success draws ✔ where the detected terminal fits a bare emoji-capable glyph, else its fallback ✓.
			const stdout = run.stdout.replace(/^✔ /, "✓ ");
			expect([args.join(" "), run.code, stdout, run.stderr]).toEqual([args.join(" "), 0, expected, ""]);
		}
	}, 120_000);
});
