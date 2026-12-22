/**
 * `omp auth-gateway stdio`: the gateway's routes as JSON lines on stdin and
 * stdout (`serveAuthGatewayStdio`), for a parent process that wants omp's
 * inference without an HTTP listener or a bearer token.
 *
 * Unlike `serve` it runs on this omp's own credentials (the broker when one is
 * configured, else the local store), models (`models.yml` and extension
 * providers included) and settings. A request's `model` is an omp model
 * selector, as `--model` takes it ({@link selectorCandidates}); an attempt
 * that fails before its reply starts moves on to the next candidate. With
 * `--exact-model` it only accepts available `provider/id` identities, with an
 * optional effort suffix on Responses requests, and never switches models.
 * Serving ends when stdin does.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createAuthGatewayRouter, serveAuthGatewayStdio } from "@oh-my-pi/pi-ai/auth-gateway";
import { type Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	formatModelStringWithRouting,
	normalizeModelPatternList,
	resolveCliModel,
} from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { expandOnlineTinyModelFallbacks } from "../tiny/online-candidates";

/** Names the caller in the gateway's logs. */
const STDIO_PEER = "stdio";

/** Model kind each non-chat route serves; other paths are chat routes. */
const ROUTE_KINDS: Record<string, ModelKind> = {
	"/v1/systemone": "judge",
	"/alpha/decisions": "judge",
	"/v1/images/generations": "image",
	"/v1/images": "image",
	"/v1/images/edits": "image",
	"/v1/audio/speech": "tts",
	"/v1/audio/transcriptions": "stt",
	"/v1/embeddings": "embedding",
	"/v1/rerank": "rerank",
	"/v1/videos": "video",
};

/**
 * Catalog kinds the gateway has a route for. Other kinds (tiny, search) have no
 * wire, so `/v1/models` never advertises them.
 */
export const GATEWAY_MODEL_KINDS: readonly ModelKind[] = ["chat", ...new Set(Object.values(ROUTE_KINDS))];

/**
 * The models a request naming `selector` may run on, in order: the model
 * `--model` would pick among models of `kind` (the first entry of a comma
 * list that resolves), then that model's configured `retry.fallbackChains`
 * (its role's chain when the entry named a role; never the role's built-in
 * priority list). Empty when no entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable"> & Partial<Pick<ModelRegistry, "hasProvider">>,
	kind: ModelKind = "chat",
): Model<Api>[] {
	const available = registry.getAvailable(kind);
	const scoped = {
		getAll: () => registry.getAll(kind),
		getAvailable: () => available,
		hasProvider: registry.hasProvider?.bind(registry),
	};
	for (const pattern of normalizeModelPatternList(selector)) {
		const { model, configuredRole } = resolveCliModel({ cliModel: pattern, modelRegistry: scoped, settings });
		if (!model) continue;
		const chain = expandOnlineTinyModelFallbacks(model, settings, available, configuredRole);
		const seen = new Set<string>();
		return [model, ...chain].filter(candidate => {
			const key = formatModelStringWithRouting(candidate);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}
	return [];
}

/**
 * The gateway router's model lookup: the model this process picked for the
 * request, or for a video poll or download (a bodiless GET whose stateless job
 * id names the model) the available video model it names.
 */
export function stdioModelResolver(
	routed: ReadonlyMap<string, Model<Api>>,
	registry: Pick<ModelRegistry, "getAvailable">,
): (id: string) => Model<Api> | undefined {
	return id => routed.get(id) ?? registry.getAvailable("video").find(model => `${model.provider}/${model.id}` === id);
}

/** Resolve a literal identity first, including IDs whose final segment looks like an effort. */
function exactCandidate(
	selector: string,
	path: string,
	kind: ModelKind,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAvailable" | "getAll">,
): { model: Model<Api>; effort?: Effort } | undefined {
	const available = registry.getAvailable(kind);
	const disabled = disabledProviderIds(settings);
	const literal = available.find(model => formatModelStringWithRouting(model) === selector);
	if (literal) return disabled.has(literal.provider) ? undefined : { model: literal };
	if (path !== "/v1/responses") return undefined;
	const colon = selector.lastIndexOf(":");
	if (colon < 0) return undefined;
	const suffix = selector.slice(colon + 1);
	const effort = THINKING_EFFORTS.find(level => level === suffix);
	if (!effort) return undefined;
	const base = selector.slice(0, colon);
	const model = available.find(model => formatModelStringWithRouting(model) === base);
	if (!model || disabled.has(model.provider) || !getSupportedEfforts(model).includes(effort)) return undefined;
	// An unavailable literal ID must not redirect to a different, available model.
	if (registry.getAll(kind).some(model => formatModelStringWithRouting(model) === selector)) return undefined;
	return { model, effort };
}

/** Serves the gateway on stdin/stdout until stdin ends, then exits. */
export async function runAuthGatewayStdio(exactModel = false): Promise<void> {
	// Claimed before extension discovery so no in-process module can read the protocol's input.
	const input = claimRpcInput();
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	const storage = await discoverAuthStorage(undefined, { settings });
	const registry = new ModelRegistry(storage);
	await registry.refresh();
	await loadCliExtensionProviders(registry, settings, cwd);

	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const router = createAuthGatewayRouter({
		storage,
		resolveModel: stdioModelResolver(routed, registry),
		listModels: () => GATEWAY_MODEL_KINDS.flatMap(kind => registry.getAvailable(kind)),
	});
	const route = async (req: Request): Promise<Response> => {
		const path = new URL(req.url).pathname;
		// Spotlight's `model` names a Stencil Cloud model, not an omp model selector.
		if (path === "/v1/spotlight") {
			if (!exactModel) return router.route(req, STDIO_PEER);
			return Response.json(
				{ error: { message: "Spotlight cannot use --exact-model", type: "invalid_request_error" } },
				{ status: 400 },
			);
		}
		// Unparseable bodies pass through for the route to reject in its own wire format.
		const body: unknown = req.body
			? await req
					.clone()
					.json()
					.catch(() => undefined)
			: undefined;
		if (!isRecord(body) || typeof body.model !== "string") return router.route(req, STDIO_PEER);
		const selector = body.model;
		const kind = ROUTE_KINDS[path] ?? "chat";
		const exact = exactModel ? exactCandidate(selector, path, kind, settings, registry) : undefined;
		const candidates = exactModel
			? exact
				? [exact.model]
				: []
			: selectorCandidates(selector, settings, registry, kind);
		if (exact && Array.isArray(body.tools) && body.tools.length > 0) {
			const compat = exact.model.compat;
			const rejectsToolChoice = compat && "supportsToolChoice" in compat && compat.supportsToolChoice === false;
			// Only Responses has this string choice; other routes keep their own wire format and prior guard.
			const automaticResponsesChoice =
				path === "/v1/responses" && (body.tool_choice === undefined || body.tool_choice === "auto");
			if (exact.model.supportsTools === false || (rejectsToolChoice && !automaticResponsesChoice)) {
				return Response.json(
					{ error: { message: `Model "${selector}" does not support tool calls`, type: "invalid_request_error" } },
					{ status: 400 },
				);
			}
			// These models can choose tools by default but cannot accept an explicit choice.
			if (rejectsToolChoice && body.tool_choice === "auto") delete body.tool_choice;
		}
		const reasoning = exact?.effort
			? { ...(isRecord(body.reasoning) ? body.reasoning : {}), effort: exact.effort }
			: body.reasoning;
		let response = Response.json(
			{ error: { message: `No available model matches "${selector}"`, type: "invalid_request_error" } },
			{ status: 404 },
		);
		for (const model of candidates) {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify({ ...body, model: key, reasoning }),
			});
			response = await router.route(attempt, STDIO_PEER);
			// 400 is the request's own fault and 499 its caller's: another model would fare no better.
			if (response.status <= 400 || response.status === 499) return response;
			logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
		}
		return response;
	};

	// Flushable, unlike `process.stdout`: quitting before a pipe drains truncates responses.
	const stdout = Bun.stdout.writer();
	try {
		await serveAuthGatewayStdio({
			input,
			write: line => {
				stdout.write(line);
				void stdout.flush();
			},
			route,
			version: VERSION,
		});
	} finally {
		router.close();
		storage.close();
		await stdout.flush();
	}
	// Idle provider sockets and settings timers would otherwise keep the process alive past stdin's end.
	await postmortem.quit(0);
}
