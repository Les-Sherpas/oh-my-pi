/**
 * `--json` output of the marketplace commands of `omp plugin`: marketplace list|add|remove|update,
 * discover, and the marketplace-path install, uninstall and upgrade (dry-run included).
 *
 * Contract: `plugin-marketplace.schema.json`. Every document carries `schemaVersion` and a `command`
 * discriminator; a failure is `{ ok: false, error: { code, message } }` on stdout with exit code 1.
 */
import type { MarketplaceManager, MarketplaceRegistryEntry, VersionChange } from "../extensibility/plugins/marketplace";
import { classifyVersionChange, parsePluginId } from "../extensibility/plugins/marketplace";
import pluginMarketplaceSchema from "./plugin-marketplace.schema.json" with { type: "json" };

export type MarketplaceJsonCommand =
	| "marketplace"
	| "marketplace list"
	| "marketplace add"
	| "marketplace remove"
	| "marketplace update"
	| "discover"
	| "install"
	| "uninstall"
	| "upgrade";

export type MarketplaceJsonErrorCode =
	| "INVALID_ARGUMENT"
	| "MARKETPLACE_NOT_FOUND"
	| "MARKETPLACE_ALREADY_EXISTS"
	| "MARKETPLACE_RENAMED"
	| "MARKETPLACE_SOURCE_UNAVAILABLE"
	| "PLUGIN_NOT_FOUND"
	| "PLUGIN_ALREADY_INSTALLED"
	| "PLUGIN_NOT_INSTALLED"
	| "PLUGIN_ID_INVALID"
	| "PLUGIN_AMBIGUOUS"
	| "SCOPE_AMBIGUOUS"
	| "OPERATION_FAILED";

export interface MarketplaceJsonError {
	code: MarketplaceJsonErrorCode;
	message: string;
}

type Scope = "user" | "project";

interface JsonFlags {
	dryRun?: boolean;
	force?: boolean;
	scope?: Scope;
}

const SCHEMA_VERSION: number = pluginMarketplaceSchema.$defs.SchemaVersion.const;

/**
 * Errors of the marketplace manager are plain `Error`s; the first matching rule names the code.
 * The test suite triggers each rule against the real manager, so a reworded message fails there.
 */
const ERROR_RULES: ReadonlyArray<[RegExp, MarketplaceJsonErrorCode]> = [
	[/^Marketplace ".*" not found/, "MARKETPLACE_NOT_FOUND"],
	[/^Marketplace ".*" (already exists|conflicts with existing marketplace)/, "MARKETPLACE_ALREADY_EXISTS"],
	[/^Marketplace catalog name changed/, "MARKETPLACE_RENAMED"],
	[
		/^(Unrecognized source format|Failed to fetch marketplace catalog|Marketplace catalog not found|Failed to parse marketplace catalog|Cloned repository|Missing or invalid field)|must be a JSON object/,
		"MARKETPLACE_SOURCE_UNAVAILABLE",
	],
	[/^Plugin ".*" not found in marketplace/, "PLUGIN_NOT_FOUND"],
	[/^Plugin ".*" is already installed/, "PLUGIN_ALREADY_INSTALLED"],
	[/installed in both user and project scope/, "SCOPE_AMBIGUOUS"],
	[/^Plugin ".*" is not installed/, "PLUGIN_NOT_INSTALLED"],
	[/^(Invalid plugin (ID|name)|Invalid marketplace name|Plugin ID exceeds)/, "PLUGIN_ID_INVALID"],
	[/^project-scoped install requires/, "INVALID_ARGUMENT"],
];

export function classifyMarketplaceError(err: unknown): MarketplaceJsonError {
	const message = err instanceof Error ? err.message : String(err);
	const rule = ERROR_RULES.find(([pattern]) => pattern.test(message));
	return { code: rule ? rule[1] : "OPERATION_FAILED", message };
}

function emit(document: Record<string, unknown>): void {
	console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...document }, null, 2));
}

export function emitMarketplaceJsonFailure(command: MarketplaceJsonCommand, error: MarketplaceJsonError): false {
	emit({ command, ok: false, error });
	return false;
}

function failure(command: MarketplaceJsonCommand, err: unknown): false {
	return emitMarketplaceJsonFailure(command, classifyMarketplaceError(err));
}

function refuseDryRunJson(command: MarketplaceJsonCommand, flags: JsonFlags): boolean {
	if (!flags.dryRun) return false;
	emitMarketplaceJsonFailure(command, {
		code: "INVALID_ARGUMENT",
		message: `--dry-run is not supported by 'plugin ${command}'. Nothing was changed.`,
	});
	return true;
}

async function pluginCount(manager: MarketplaceManager, name: string): Promise<number | null> {
	try {
		return (await manager.listAvailablePlugins(name)).length;
	} catch {
		return null;
	}
}

async function marketplaceRow(manager: MarketplaceManager, entry: MarketplaceRegistryEntry) {
	return {
		name: entry.name,
		source: entry.sourceUri,
		sourceType: entry.sourceType,
		pluginCount: await pluginCount(manager, entry.name),
		addedAt: entry.addedAt,
		updatedAt: entry.updatedAt,
	};
}

async function catalogVersions(manager: MarketplaceManager, name: string): Promise<Map<string, string | null>> {
	const versions = new Map<string, string | null>();
	for (const plugin of await manager.listAvailablePlugins(name)) versions.set(plugin.name, plugin.version ?? null);
	return versions;
}

function diffCatalogs(before: Map<string, string | null>, after: Map<string, string | null>) {
	const added = [...after.keys()].filter(name => !before.has(name)).sort();
	const removed = [...before.keys()].filter(name => !after.has(name)).sort();
	const updated: { name: string; from: string | null; to: string | null }[] = [];
	for (const [name, to] of after) {
		if (before.has(name) && before.get(name) !== to) updated.push({ name, from: before.get(name) ?? null, to });
	}
	updated.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return { added, removed, updated };
}

async function updateOne(manager: MarketplaceManager, name: string) {
	let before: Map<string, string | null> | null = null;
	try {
		before = await catalogVersions(manager, name);
	} catch {
		// An unreadable cached catalog does not stop the refresh that may repair it.
	}
	try {
		await manager.updateMarketplace(name);
		const after = await catalogVersions(manager, name);
		return {
			name,
			status: "updated" as const,
			changes: diffCatalogs(before ?? new Map(), after),
			error: null,
		};
	} catch (err) {
		return { name, status: "failed" as const, changes: null, error: classifyMarketplaceError(err) };
	}
}

/** `omp plugin marketplace <subcommand> --json`. Returns false when it printed a failure. */
export async function runMarketplaceJson(
	subcommand: string,
	args: string[],
	flags: JsonFlags,
	manager: MarketplaceManager,
): Promise<boolean> {
	switch (subcommand) {
		case "add": {
			const source = args[1];
			if (!source) {
				return emitMarketplaceJsonFailure("marketplace add", {
					code: "INVALID_ARGUMENT",
					message: "Usage: plugin marketplace add <source>",
				});
			}
			if (refuseDryRunJson("marketplace add", flags)) return false;
			try {
				const entry = await manager.addMarketplace(source);
				emit({ command: "marketplace add", ok: true, marketplace: await marketplaceRow(manager, entry) });
				return true;
			} catch (err) {
				return failure("marketplace add", err);
			}
		}
		case "remove":
		case "rm": {
			const name = args[1];
			if (!name) {
				return emitMarketplaceJsonFailure("marketplace remove", {
					code: "INVALID_ARGUMENT",
					message: "Usage: plugin marketplace remove <name>",
				});
			}
			if (refuseDryRunJson("marketplace remove", flags)) return false;
			try {
				await manager.removeMarketplace(name);
				emit({ command: "marketplace remove", ok: true, removed: name });
				return true;
			} catch (err) {
				return failure("marketplace remove", err);
			}
		}
		case "update": {
			if (refuseDryRunJson("marketplace update", flags)) return false;
			try {
				const names = args[1] ? [args[1]] : (await manager.listMarketplaces()).map(m => m.name);
				const results = [];
				for (const name of names) results.push(await updateOne(manager, name));
				const ok = results.every(result => result.status === "updated");
				emit({ command: "marketplace update", ok, results });
				return ok;
			} catch (err) {
				return failure("marketplace update", err);
			}
		}
		case "list": {
			try {
				const marketplaces = [];
				for (const entry of await manager.listMarketplaces())
					marketplaces.push(await marketplaceRow(manager, entry));
				emit({ command: "marketplace list", ok: true, marketplaces });
				return true;
			} catch (err) {
				return failure("marketplace list", err);
			}
		}
		default:
			return emitMarketplaceJsonFailure("marketplace", {
				code: "INVALID_ARGUMENT",
				message: `Unknown marketplace subcommand: ${subcommand}. Valid subcommands: add, remove, update, list`,
			});
	}
}

/** `omp plugin discover [marketplace] --json`. Returns false when it printed a failure. */
export async function runDiscoverJson(marketplace: string | undefined, manager: MarketplaceManager): Promise<boolean> {
	try {
		const names = marketplace === undefined ? (await manager.listMarketplaces()).map(m => m.name) : [marketplace];
		const plugins = [];
		for (const name of names) {
			for (const plugin of await manager.listAvailablePlugins(name)) {
				plugins.push({
					name: plugin.name,
					marketplace: name,
					version: plugin.version ?? null,
					description: plugin.description ?? null,
				});
			}
		}
		emit({ command: "discover", ok: true, marketplace: marketplace ?? null, plugins });
		return true;
	} catch (err) {
		return failure("discover", err);
	}
}

async function installedVersion(manager: MarketplaceManager, pluginId: string, scope: Scope): Promise<string | null> {
	const installed = await manager.listInstalledPlugins();
	return installed.find(p => p.id === pluginId && p.scope === scope)?.entries[0]?.version ?? null;
}

/** `omp plugin install name@marketplace --json`, dry-run included. Returns false when it printed a failure. */
export async function runMarketplaceInstallJson(
	manager: MarketplaceManager,
	target: { name: string; marketplace: string },
	flags: JsonFlags,
): Promise<boolean> {
	const plugin = `${target.name}@${target.marketplace}`;
	const scope: Scope = flags.scope ?? "user";
	try {
		const from = await installedVersion(manager, plugin, scope);
		if (flags.dryRun) {
			await manager.validateInstallPlugin(target.name, target.marketplace, { force: flags.force, scope });
			const info = await manager.getPluginInfo(target.name, target.marketplace);
			emit({
				command: "install",
				ok: true,
				dryRun: true,
				plugin,
				marketplace: target.marketplace,
				scope,
				from,
				to: info?.version ?? null,
				installPath: null,
			});
			return true;
		}
		const entry = await manager.installPlugin(target.name, target.marketplace, { force: flags.force, scope });
		emit({
			command: "install",
			ok: true,
			dryRun: false,
			plugin,
			marketplace: target.marketplace,
			scope: entry.scope,
			from,
			to: entry.version,
			installPath: entry.installPath,
		});
		return true;
	} catch (err) {
		return failure("install", err);
	}
}

export type MarketplaceUninstallJsonOutcome = "done" | "failed" | "not-marketplace";

/**
 * `omp plugin uninstall <name> --json` for a marketplace install, resolving a bare name the way the text
 * path does. `not-marketplace` leaves the argument to the npm path.
 */
export async function runMarketplaceUninstallJson(
	manager: MarketplaceManager,
	rawName: string,
	flags: JsonFlags,
): Promise<MarketplaceUninstallJsonOutcome> {
	const installed = await manager.listInstalledPlugins();
	const ids = [...new Set(installed.map(p => p.id))];
	let plugin = rawName;
	if (!ids.includes(plugin)) {
		const candidates = ids.filter(id => id.slice(0, id.lastIndexOf("@")) === rawName);
		if (candidates.length > 1) {
			emitMarketplaceJsonFailure("uninstall", {
				code: "PLUGIN_AMBIGUOUS",
				message: `${rawName} is installed from ${candidates.length} marketplaces. Qualify it: ${candidates.join(", ")}`,
			});
			return "failed";
		}
		if (candidates.length === 0) return "not-marketplace";
		plugin = candidates[0] as string;
	}
	try {
		const wouldRemove = installed
			.filter(p => p.id === plugin && (flags.scope === undefined || p.scope === flags.scope))
			.map(p => ({ scope: p.scope, version: p.entries[0]?.version ?? null }));
		await manager.uninstallPlugin(plugin, flags.scope, { dryRun: flags.dryRun });
		emit({
			command: "uninstall",
			ok: true,
			dryRun: flags.dryRun ?? false,
			plugin,
			removed: wouldRemove,
		});
		return "done";
	} catch (err) {
		failure("uninstall", err);
		return "failed";
	}
}

function upgradeRow(plugin: string, scope: Scope, from: string | null, to: string | null, change?: VersionChange) {
	return {
		plugin,
		scope,
		from,
		to,
		change: change ?? (from !== null && to !== null ? classifyVersionChange(from, to) : null),
	};
}

/**
 * `omp plugin upgrade [name@marketplace] --json`, dry-run included; no id upgrades every outdated plugin.
 * Returns false when it printed a failure.
 */
export async function runMarketplaceUpgradeJson(
	manager: MarketplaceManager,
	pluginId: string | undefined,
	flags: JsonFlags,
): Promise<boolean> {
	const dryRun = flags.dryRun ?? false;
	try {
		if (pluginId === undefined) {
			const rows = dryRun ? await manager.previewUpgradeAllPlugins() : await manager.upgradeAllPlugins();
			emit({
				command: "upgrade",
				ok: true,
				dryRun,
				upgrades: rows.map(row => upgradeRow(row.pluginId, row.scope, row.from, row.to)),
			});
			return true;
		}
		if (!parsePluginId(pluginId)) {
			return emitMarketplaceJsonFailure("upgrade", {
				code: "PLUGIN_ID_INVALID",
				message: `Invalid plugin ID: "${pluginId}". Expected "name@marketplace".`,
			});
		}
		const preview = await manager.previewUpgradePlugin(pluginId, flags.scope);
		if (dryRun) {
			emit({
				command: "upgrade",
				ok: true,
				dryRun,
				upgrades: preview.map(row => upgradeRow(pluginId, row.scope, row.from ?? null, row.to ?? null, row.change)),
			});
			return true;
		}
		const entries = flags.scope
			? [await manager.upgradePlugin(pluginId, flags.scope)]
			: await manager.upgradePluginAcrossScopes(pluginId);
		emit({
			command: "upgrade",
			ok: true,
			dryRun,
			upgrades: entries.map(entry =>
				upgradeRow(
					pluginId,
					entry.scope,
					preview.find(row => row.scope === entry.scope)?.from ?? null,
					entry.version,
				),
			),
		});
		return true;
	} catch (err) {
		return failure("upgrade", err);
	}
}
