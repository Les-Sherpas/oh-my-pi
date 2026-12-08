/** Minimal GitHub REST client for publish-tap.ts: every non-2xx fails loudly unless the caller names the 404 it expects. */
export interface TapGithub {
	/** `expectNotFound` is true only for a lookup whose absence is normal (release or file not there yet). */
	request(url: string, init?: RequestInit, expectNotFound?: boolean): Promise<Response>;
}

export function tapGithub(token: string, fetchImpl: typeof fetch = fetch): TapGithub {
	const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
	return {
		async request(url, init = {}, expectNotFound = false) {
			const response = await fetchImpl(url, { ...init, headers: { ...headers, ...init.headers } });
			if (response.ok || (expectNotFound && response.status === 404)) return response;
			throw new Error(`${init.method ?? "GET"} ${url}: HTTP ${response.status} ${await response.text()}`);
		},
	};
}
