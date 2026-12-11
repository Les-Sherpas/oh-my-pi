/**
 * Contract test for `omp plugin list --json` against `src/cli/plugin-list.schema.json`.
 *
 * Runs the real CLI in a scratch HOME holding one fixture plugin of each kind and
 * validates its stdout against the schema. The fixture fills every field the schema
 * declares, so a field added, removed or retyped in the output fails validation or
 * the coverage check; a schema edit that changes its shape fails the digest pin
 * until `schemaVersion` is bumped and the new digest recorded.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fromJsonSchema } from "@oh-my-pi/omptype";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import schema from "../src/cli/plugin-list.schema.json" with { type: "json" };

/**
 * Digest of the schema's shape (documentation strings stripped) for each released
 * `schemaVersion`. A shape change needs a new version: bump `schemaVersion.const`,
 * add its digest here, never edit a released row.
 */
const SHAPE_DIGESTS: Record<number, string> = {
	1: "a13de6a1863b11b4621a6883cf2f98334d5d17ec3071d038e560db488e2e61e4",
};

const DOC_KEYWORDS = new Set(["description", "title", "$comment"]);

/** Canonical JSON of the schema without its documentation strings, keys sorted. */
function canonicalShape(node: unknown): string {
	if (Array.isArray(node)) return `[${node.map(canonicalShape).join(",")}]`;
	if (node === null || typeof node !== "object") return JSON.stringify(node);
	const entries = Object.entries(node)
		.filter(([key, value]) => !(DOC_KEYWORDS.has(key) && typeof value === "string"))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${canonicalShape(value)}`).join(",")}}`;
}

type SchemaNode = Record<string, unknown>;

function resolveRef(node: SchemaNode): SchemaNode {
	const ref = node.$ref;
	if (typeof ref !== "string") return node;
	const name = ref.replace("#/$defs/", "");
	return (schema.$defs as Record<string, SchemaNode>)[name];
}

/** Every `a.b[].c` property path the schema declares, following `$ref`s. */
function declaredPaths(node: SchemaNode, prefix: string, out: Set<string>): Set<string> {
	const resolved = resolveRef(node);
	const properties = resolved.properties as Record<string, SchemaNode> | undefined;
	for (const [key, child] of Object.entries(properties ?? {})) {
		const childPath = prefix ? `${prefix}.${key}` : key;
		out.add(childPath);
		declaredPaths(child, childPath, out);
	}
	const items = resolved.items as SchemaNode | undefined;
	if (items) declaredPaths(items, `${prefix}[]`, out);
	return out;
}

/** Every property path present in `value`, restricted to paths the schema declares. */
function observedPaths(value: unknown, prefix: string, declared: Set<string>, out: Set<string>): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) observedPaths(item, `${prefix}[]`, declared, out);
	} else if (value !== null && typeof value === "object") {
		for (const [key, child] of Object.entries(value)) {
			const childPath = prefix ? `${prefix}.${key}` : key;
			if (!declared.has(childPath)) continue;
			out.add(childPath);
			observedPaths(child, childPath, declared, out);
		}
	}
	return out;
}

const CLI = path.join(import.meta.dir, "..", "src", "cli.ts");
const NPM_PLUGIN = "fixture-npm-plugin";
const MARKETPLACE_ID = "fixture-plugin@fixture-market";
const INSTALL_FIELDS = {
	version: "2.0.0",
	installedAt: "2026-01-01T00:00:00.000Z",
	lastUpdated: "2026-01-02T00:00:00.000Z",
	gitCommitSha: "0123456789abcdef0123456789abcdef01234567",
	enabled: true,
};

/** Lays out one npm plugin and one marketplace plugin installed in both scopes. */
async function writeFixture(home: string, project: string): Promise<void> {
	const pluginsDir = path.join(home, ".omp", "plugins");
	await Bun.write(
		path.join(pluginsDir, "package.json"),
		JSON.stringify({ name: "omp-plugins", private: true, dependencies: { [NPM_PLUGIN]: "1.2.3" } }),
	);
	await Bun.write(
		path.join(pluginsDir, "node_modules", NPM_PLUGIN, "package.json"),
		JSON.stringify({
			name: NPM_PLUGIN,
			version: "1.2.3",
			omp: {
				description: "Fixture plugin",
				extensions: ["./extension.ts"],
				features: { extra: { description: "Extra feature", default: false } },
			},
		}),
	);
	await Bun.write(
		path.join(pluginsDir, "omp-plugins.lock.json"),
		JSON.stringify({
			plugins: { [NPM_PLUGIN]: { version: "1.2.3", enabledFeatures: ["extra"], enabled: true } },
			settings: {},
		}),
	);
	await Bun.write(
		path.join(pluginsDir, "installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: {
				[MARKETPLACE_ID]: [
					{ scope: "user", installPath: path.join(pluginsDir, "cache", "fixture-plugin"), ...INSTALL_FIELDS },
				],
			},
		}),
	);
	await fs.mkdir(path.join(project, ".git"), { recursive: true });
	const projectPluginsDir = path.join(project, ".omp", "plugins");
	await Bun.write(
		path.join(projectPluginsDir, "installed_plugins.json"),
		JSON.stringify({
			version: 2,
			plugins: {
				[MARKETPLACE_ID]: [
					{
						scope: "project",
						installPath: path.join(projectPluginsDir, "cache", "fixture-plugin"),
						...INSTALL_FIELDS,
					},
				],
			},
		}),
	);
}

async function runPluginListJson(home: string, project: string): Promise<unknown> {
	const env: Record<string, string | undefined> = { ...process.env, HOME: home };
	for (const key of ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "OMP_PROFILE", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
		delete env[key];
	}
	const proc = Bun.spawn([process.execPath, CLI, "plugin", "list", "--json"], {
		cwd: project,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	if (exitCode !== 0) throw new Error(`omp plugin list --json exited ${exitCode}:\n${stderr}`);
	return JSON.parse(stdout);
}

describe("omp plugin list --json", () => {
	let root = "";
	let output: unknown;

	beforeAll(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plugin-list-schema-"));
		const home = path.join(root, "home");
		const project = path.join(root, "project");
		await writeFixture(home, project);
		output = await runPluginListJson(home, project);
	}, 60_000);

	afterAll(async () => {
		if (root) await removeWithRetries(root);
	});

	test("schema shape matches the digest recorded for its schemaVersion", () => {
		const version = schema.properties.schemaVersion.const;
		const digest = new Bun.CryptoHasher("sha256").update(canonicalShape(schema)).digest("hex");
		expect(
			SHAPE_DIGESTS[version],
			"plugin-list.schema.json changed shape: bump schemaVersion and record its digest in SHAPE_DIGESTS",
		).toBe(digest);
	});

	test("real output validates against the schema", () => {
		const validate = fromJsonSchema(schema);
		expect(validate.allows(output), JSON.stringify(output, null, 2)).toBe(true);
	});

	test("fixture output exercises every field the schema declares", () => {
		const declared = declaredPaths(schema, "", new Set());
		const observed = observedPaths(output, "", declared, new Set());
		expect([...declared].filter(field => !observed.has(field)).sort()).toEqual([]);
	});

	test("output reports the fixture plugins", () => {
		const result = output as {
			schemaVersion: number;
			npm: { name: string; enabledFeatures: string[] | null }[];
			marketplace: { id: string; scope: string; shadowedBy?: string }[];
		};
		expect(result.schemaVersion).toBe(schema.properties.schemaVersion.const);
		expect(result.npm.map(plugin => [plugin.name, plugin.enabledFeatures])).toEqual([[NPM_PLUGIN, ["extra"]]]);
		expect(result.marketplace.map(plugin => [plugin.id, plugin.scope, plugin.shadowedBy])).toEqual([
			[MARKETPLACE_ID, "project", undefined],
			[MARKETPLACE_ID, "user", "project"],
		]);
	});
});
