/** A real Streamable HTTP MCP server on 127.0.0.1 that either answers or refuses every MCP request with a 401. */
export type FakeMcpBehavior = { tools: string[] } | { refuse: { challenge: string; body: object } };

export interface FakeMcpServer {
	/** Base URL; the MCP endpoint is `${origin}/mcp`. */
	origin: string;
	url: string;
	stop(): void;
}

/** `routes` answer by pathname with JSON, before the MCP endpoint (e.g. an OAuth token endpoint). */
export function startFakeMcpServer(behavior: FakeMcpBehavior, routes: Record<string, object> = {}): FakeMcpServer {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 0,
		async fetch(request) {
			const route = routes[new URL(request.url).pathname];
			if (route) return Response.json(route);
			if ("refuse" in behavior) {
				return Response.json(behavior.refuse.body, {
					status: 401,
					headers: { "WWW-Authenticate": behavior.refuse.challenge },
				});
			}
			if (request.method === "GET") return new Response(null, { status: 405 });
			if (request.method !== "POST") return new Response(null, { status: 200 });
			const message = (await request.json()) as { id?: string | number; method: string };
			if (message.id === undefined) return new Response(null, { status: 202 });
			let result: unknown = {};
			if (message.method === "initialize") {
				result = {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "fake", version: "1.0.0" },
				};
			} else if (message.method === "tools/list") {
				result = { tools: behavior.tools.map(name => ({ name, inputSchema: { type: "object" } })) };
			}
			return Response.json({ jsonrpc: "2.0", id: message.id, result });
		},
	});
	const origin = `http://127.0.0.1:${server.port}`;
	return { origin, url: `${origin}/mcp`, stop: () => server.stop(true) };
}
