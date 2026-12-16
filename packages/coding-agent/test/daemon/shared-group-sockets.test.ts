import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { IpcConnection, IpcServer, ipcEndpoint, TouchBroker, TouchOwner } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";

const mode = (target: string): number => fs.statSync(target).mode & 0o7777;

// Another uid cannot be played here; what the daemon's group needs is the mode, and a connect that still works.
describe.skipIf(process.platform === "win32")("daemon sockets of a shared group", () => {
	it("an IPC socket, its bind lock and a dir made for it are group-writable only when asked", async () => {
		await using temp = await TempDir.create("omp-shared-sock-");
		for (const [sharedGroup, sock, dir] of [
			[true, 0o660, 0o2770],
			[false, 0o600, 0o700],
		] as const) {
			const run = temp.join(`run-${sharedGroup}`);
			const endpoint = ipcEndpoint(run, "d");
			const server = await IpcServer.listen(endpoint, { framing: "lines", sharedGroup }, () => {});
			try {
				expect(mode(endpoint)).toBe(sock);
				expect(mode(`${endpoint}.bind.lock`)).toBe(sock);
				expect(mode(run) & 0o7777).toBe(dir);
				const client = await IpcConnection.connect(endpoint, { framing: "lines", timeoutMs: 2000, sharedGroup });
				client.destroy();
			} finally {
				await server.close();
			}
		}
	});

	it("a touch broker socket follows the same mode and still takes an owner", async () => {
		await using temp = await TempDir.create("omp-shared-touch-");
		const endpoint = ipcEndpoint(temp.join("run"), "touch");
		const broker = await TouchBroker.listen(endpoint, "token", () => {}, true);
		try {
			expect(mode(endpoint)).toBe(0o660);
			const owner = await TouchOwner.connect(endpoint, "token", true);
			owner.close();
		} finally {
			await broker.close();
		}
	});
});
