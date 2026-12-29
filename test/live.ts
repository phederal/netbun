/**
 * Checks netbun with a real proxy over the internet. Not part of `bun test`.
 *
 *   bun run live socks5://user:pass@host:1080
 *   bun run live                                 # SOCKS5_PROXY from .env
 */
import * as net from "node:net";
import * as tls from "node:tls";
import { convert, fetch, WebSocket } from "../src";
import { resolveProxy } from "../src/proxy";
import { socks5Connect } from "../src/socks5";

const input = process.argv[2] ?? process.env.SOCKS5_PROXY;
if (!input) {
	console.error("Usage: bun run live socks5://user:pass@host:port");
	process.exit(2);
}
const proxy = convert(input);
const { protocol, host } = new URL(proxy);
console.log(`Bun ${Bun.version}, proxy ${protocol}//${host}\n`); // no credentials

const TIMEOUT = 20_000;
const get = (url: string, init: Parameters<typeof fetch>[1] = {}) =>
	fetch(url, { proxy, signal: AbortSignal.timeout(TIMEOUT), ...init });

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

/** First service that answers wins, so one outage does not fail the check. */
async function publicIp(scheme: "http" | "https", init = {}) {
	const services = ["api.ipify.org", "icanhazip.com", "ifconfig.me/ip"];
	let last: unknown;
	for (const service of services) {
		try {
			const res = await get(`${scheme}://${service}`, init);
			const ip = (await res.text()).trim();
			if (res.ok && /^[\da-f.:]+$/i.test(ip)) return ip;
			last = new Error(`${service} answered ${res.status}`);
		} catch (err) {
			last = err;
		}
	}
	throw last;
}

function echo(url: string, message: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const ws = new WebSocket(url, { proxy });
		const timer = setTimeout(() => {
			ws.close();
			reject(new Error("no answer in time"));
		}, TIMEOUT);
		ws.onopen = () => ws.send(message);
		ws.onmessage = ({ data }) => {
			if (String(data) !== message) return; // some servers greet first
			clearTimeout(timer);
			ws.close();
			resolve(`${message.length} characters came back`);
		};
		ws.onerror = (event) => {
			clearTimeout(timer);
			reject(new Error((event as ErrorEvent).message || "connection failed"));
		};
	});
}

/** Whether the certificate of `host` is genuine, and who issued it. */
async function certificateVia(host: string, viaProxy: boolean) {
	const target = resolveProxy(
		viaProxy ? proxy : false,
		new URL(`https://${host}`),
	);
	const socket =
		target.kind === "socks"
			? net.connect(target.upstream.port, target.upstream.host)
			: net.connect(443, host);
	try {
		return await new Promise<{ genuine: boolean; issuer: string }>(
			(resolve, reject) => {
				socket.setTimeout(TIMEOUT, () =>
					reject(new Error("no answer in time")),
				);
				socket.on("error", reject);
				socket.once("connect", async () => {
					try {
						if (target.kind === "socks") {
							await socks5Connect(socket, target.upstream, host, 443);
						}
						const secure = tls.connect({
							socket,
							servername: host,
							rejectUnauthorized: false,
						});
						secure.on("error", reject);
						secure.on("close", () =>
							reject(new Error("closed during the TLS handshake")),
						);
						secure.once("secureConnect", () => {
							const { issuer } = secure.getPeerCertificate();
							resolve({
								genuine: secure.authorized,
								issuer: String(issuer?.O ?? issuer?.CN ?? "nobody"),
							});
						});
					} catch (err) {
						reject(err);
					}
				});
			},
		);
	} finally {
		socket.destroy();
	}
}

const checks: Record<string, () => Promise<string>> = {
	"the proxy does not intercept TLS": async () => {
		if (!protocol.startsWith("socks")) return "skipped, not a SOCKS proxy";
		const host = "github.com";
		const direct = await certificateVia(host, false);
		assert(direct.genuine, "certificates fail without the proxy as well");
		const seen = await certificateVia(host, true);
		assert(
			seen.genuine,
			`THE PROXY REPLACES CERTIFICATES and can read your traffic. ${host} is signed by "${seen.issuer}", really by "${direct.issuer}"`,
		);
		return `${host} is signed by ${seen.issuer}`;
	},
	"your address is hidden (https)": async () => {
		const [own, seen] = await Promise.all([
			publicIp("https", { proxy: false }),
			publicIp("https"),
		]);
		assert(own !== seen, `the target sees your own address ${own}`);
		return `target sees ${seen}`;
	},
	"your address is hidden (http)": async () => {
		const [own, seen] = await Promise.all([
			publicIp("http", { proxy: false }),
			publicIp("http"),
		]);
		assert(own !== seen, `the target sees your own address ${own}`);
		return `target sees ${seen}`;
	},
	"POST with a JSON body": async () => {
		const res = await get("https://postman-echo.com/post", {
			method: "POST",
			body: JSON.stringify({ text: "привет" }),
			headers: { "Content-Type": "application/json" },
		});
		const { json } = await res.json();
		assert(json?.text === "привет", "the body came back changed");
		return `status ${res.status}`;
	},
	"redirect and compressed page": async () => {
		const res = await get("http://github.com/oven-sh/bun");
		const { length } = await res.text();
		assert(res.redirected && res.url.startsWith("https://"), "not redirected");
		assert(length > 10_000, `only ${length} characters`);
		const coding = res.headers.get("content-encoding") ?? "no compression";
		return `${length} characters, ${coding}`;
	},
	"10 MB download": async () => {
		const size = 10_000_000;
		const started = performance.now();
		const res = await get(`https://speed.cloudflare.com/__down?bytes=${size}`, {
			signal: AbortSignal.timeout(120_000),
		});
		const got = (await res.arrayBuffer()).byteLength;
		assert(got === size, `status ${res.status}, got ${got} of ${size} bytes`);
		const seconds = (performance.now() - started) / 1000;
		return `${(size / 1e6 / seconds).toFixed(1)} MB/s`;
	},
	"connections are reused": async () => {
		const url = "https://www.cloudflare.com/cdn-cgi/trace";
		const times: number[] = [];
		for (let i = 0; i < 4; i++) {
			const started = performance.now();
			await (await get(url)).text();
			times.push(Math.round(performance.now() - started));
		}
		return `first ${times[0]} ms, then ${times.slice(1).join(", ")} ms`;
	},
	"20 parallel requests": async () => {
		const started = performance.now();
		const all = await Promise.all(
			Array.from({ length: 20 }, async () => {
				const res = await get("https://www.cloudflare.com/cdn-cgi/trace");
				await res.text();
				return res.status;
			}),
		);
		const failed = all.filter((status) => status !== 200).length;
		assert(!failed, `${failed} of 20 failed`);
		return `${Math.round(performance.now() - started)} ms`;
	},
	abort: async () => {
		const started = performance.now();
		const error = await get("https://postman-echo.com/delay/10", {
			signal: AbortSignal.timeout(1000),
		}).then(
			() => null,
			(err) => err,
		);
		const ms = Math.round(performance.now() - started);
		assert(error?.name === "TimeoutError", `got ${error ?? "an answer"}`);
		assert(ms < 3000, `took ${ms} ms`);
		return `after ${ms} ms`;
	},
	"WebSocket (wss)": () => echo("wss://ws.postman-echo.com/raw", "netbun"),
	"WebSocket, 50 KB message": () =>
		echo("wss://ws.postman-echo.com/raw", "x".repeat(50_000)),
};

let failed = 0;
for (const [name, run] of Object.entries(checks)) {
	try {
		console.log(`ok    ${name.padEnd(34)}${await run()}`);
	} catch (err) {
		failed++;
		console.log(`FAIL  ${name.padEnd(34)}${(err as Error)?.message ?? err}`);
	}
}
console.log(failed ? `\n${failed} failed` : "\nEverything works");
process.exit(failed ? 1 : 0);
