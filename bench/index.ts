/**
 * bun run bench
 *
 * Compares netbun over SOCKS5 with native Bun (direct and over an HTTP proxy)
 * and with node:http + socks-proxy-agent. All servers are local, so the numbers
 * show the overhead of the client, not of a network.
 *
 * BENCH_OLD=/path/to/another/src/fetch.ts adds another netbun version.
 */
import * as http from "node:http";
import * as https from "node:https";
import { SocksProxyAgent } from "socks-proxy-agent";
import { fetch, WebSocket } from "../src";
import type { BenchServers } from "./servers";

for (const name of Object.keys(process.env)) {
	if (/_proxy$/i.test(name)) delete process.env[name];
}

const ROUNDS = 5;
const ROUND_MS = 150;
const tls = { rejectUnauthorized: false };

// Every client gets a process of its own. In a shared one they evict each other
// from Bun's pool of 64 idle connections and spoil each other's JIT code.
const only = process.argv[2];
if (!only) {
	console.log(`Bun ${Bun.version}, median of ${ROUNDS} x ${ROUND_MS} ms`);
	const groups = ["no proxy", "HTTP proxy", "netbun", "socks-proxy-agent"];
	if (process.env.BENCH_OLD) groups.push("previous");
	for (const group of groups) {
		const run = Bun.spawn([process.execPath, import.meta.path, group], {
			stdout: "inherit",
			stderr: "inherit",
		});
		if (await run.exited) process.exit(1);
	}
	process.exit(0);
}

const { promise, resolve } = Promise.withResolvers<BenchServers>();
const child = Bun.spawn([process.execPath, `${import.meta.dir}/servers.ts`], {
	ipc: resolve,
	stdout: "inherit",
	stderr: "inherit",
});
const servers = await promise;

type Get = (url: string) => Promise<number>;
const size = async (res: Response) => (await res.arrayBuffer()).byteLength;

const agent = new SocksProxyAgent(
	servers.socksProxy.replace("socks5:", "socks5h:"),
	{ keepAlive: true },
);
const clients: Record<string, Get> = {
	"native fetch, no proxy": async (url) =>
		size(await globalThis.fetch(url, { tls })),
	"native fetch, HTTP proxy": async (url) =>
		size(await globalThis.fetch(url, { tls, proxy: servers.httpProxy })),
	"netbun fetch, SOCKS5": async (url) =>
		size(await fetch(url, { tls, proxy: servers.socksProxy })),
	"node:http + socks-proxy-agent": (url) =>
		new Promise((done, fail) => {
			const { get } = url.startsWith("https") ? https : http;
			get(url, { agent, ...tls }, (res) => {
				let bytes = 0;
				res.on("data", (chunk) => {
					bytes += chunk.length;
				});
				res.on("end", () => done(bytes));
				res.on("error", fail);
			}).on("error", fail);
		}),
};
if (process.env.BENCH_OLD) {
	const old = await import(process.env.BENCH_OLD);
	// Versions before 1.0 cannot do https to an IP address. The proxy resolves
	// "localhost" without a DNS query, so the comparison stays fair.
	clients["previous version, SOCKS5"] = async (url) =>
		size(
			await old.fetch(url.replace("127.0.0.1", "localhost"), {
				tls,
				proxy: servers.socksProxy,
			}),
		);
}

const median = (values: number[]) =>
	values.sort((a, b) => a - b)[values.length >> 1] as number;

/** Runs `work` in `parallel` loops; returns operations per second. */
async function rate(work: () => Promise<unknown>, parallel: number) {
	let count = 0;
	const started = performance.now();
	const loop = async () => {
		while (performance.now() - started < ROUND_MS) {
			await work();
			count++;
		}
	};
	await Promise.all(Array.from({ length: parallel }, loop));
	return (count * 1000) / (performance.now() - started);
}

/** Measures the entries of this process's client. */
async function compare(
	title: string,
	entries: Record<string, () => Promise<number>>,
	unit: string,
) {
	for (const [name, run] of Object.entries(entries)) {
		if (!name.includes(only as string)) continue;
		for (let i = 0; i < 6; i++) await run(); // warm up
		const values: number[] = [];
		for (let i = 0; i < ROUNDS; i++) values.push(await run());
		const value = String(Math.round(median(values))).padStart(8);
		console.log(`${name.padEnd(32)}${title.padEnd(38)}${value} ${unit}`);
	}
}

for (const scheme of ["http", "https"] as const) {
	const base = servers[scheme];
	for (const [title, path, bytes, parallel] of [
		["small responses, 1 at a time", "/", 2, 1],
		["small responses, 50 parallel", "/", 2, 50],
		["1 MB downloads, 4 parallel", `/bytes/${1 << 20}`, 1 << 20, 4],
	] as const) {
		const megabytes = bytes > 1000;
		await compare(
			`${scheme}: ${title}`,
			Object.fromEntries(
				Object.entries(clients).map(([name, get]) => [
					name,
					() =>
						rate(async () => {
							const got = await get(base + path);
							if (got !== bytes) throw new Error(`${name}: got ${got} bytes`);
						}, parallel),
				]),
			),
			megabytes ? "MB/s" : "req/s",
		);
	}
}

/** Echo round trips over one open socket. */
async function openEcho(create: () => globalThis.WebSocket) {
	const ws = create();
	await new Promise((done, fail) => {
		ws.onmessage = done; // the server greets first
		ws.onerror = fail;
	});
	return {
		ws,
		echo: (message: string) =>
			new Promise<void>((done) => {
				ws.onmessage = () => done();
				ws.send(message);
			}),
	};
}

for (const scheme of ["ws", "wss"] as const) {
	const url = servers[scheme];
	const sockets = {
		"native WebSocket, no proxy": () => new globalThis.WebSocket(url, { tls }),
		"native WebSocket, HTTP proxy": () =>
			new globalThis.WebSocket(url, { tls, proxy: servers.httpProxy }),
		"netbun WebSocket, SOCKS5": () =>
			new WebSocket(url, { tls, proxy: servers.socksProxy }),
	};
	const open = await Promise.all(
		Object.entries(sockets).map(
			async ([name, create]) => [name, await openEcho(create)] as const,
		),
	);
	for (const [title, message] of [
		["32 B echo round trips", "x".repeat(32)],
		["64 KB echo round trips", "x".repeat(65536)],
	] as const) {
		await compare(
			`${scheme}: ${title}`,
			Object.fromEntries(
				open.map(([name, { echo }]) => [
					name,
					() => rate(() => echo(message), 1),
				]),
			),
			"msg/s",
		);
	}
	for (const [, { ws }] of open) ws.close();
	await compare(
		`${scheme}: open and close`,
		Object.fromEntries(
			Object.entries(sockets).map(([name, create]) => [
				name,
				() =>
					rate(async () => {
						(await openEcho(create)).ws.close();
					}, 1),
			]),
		),
		"conn/s",
	);
}

child.kill();
process.exit(0);
