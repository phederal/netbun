import { afterAll, beforeAll, expect, test } from "bun:test";
import { fetch as netbun } from "../src";
import { clearProxyEnv } from "./utils/env";
import { startSocksProxy, type TestProxy } from "./utils/proxies";
import {
	startRawServer,
	startWebServer,
	type TestServer,
} from "./utils/servers";

/** Every case must give the same result natively and through SOCKS5. */
type Fetch = (url: string, init?: BunFetchRequestInit) => Promise<Response>;

let web: TestServer;
let socks: TestProxy;
beforeAll(async () => {
	clearProxyEnv();
	web = startWebServer();
	socks = await startSocksProxy();
});
afterAll(async () => {
	await socks.close();
	await web.close();
});

const redirects = async (fetch: Fetch, count: number, init = {}) => {
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req) {
			const left = Number(new URL(req.url).pathname.slice(1));
			return left
				? new Response(null, {
						status: 302,
						headers: { Location: `/${left - 1}` },
					})
				: new Response("end");
		},
	});
	try {
		const res = await fetch(`http://127.0.0.1:${server.port}/${count}`, init);
		return await res.text();
	} catch {
		return "rejected";
	} finally {
		await server.stop(true);
	}
};

/** The server closes the connection on its second request. */
const stale = async (fetch: Fetch, method: string, body?: string) => {
	const seen = new Set<number>();
	const server = await startRawServer((socket, _request, id) => {
		if (seen.has(id)) socket.destroy();
		else socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		seen.add(id);
	});
	try {
		await (await fetch(server.url)).text();
		await Bun.sleep(20);
		return await (await fetch(server.url, { method, body })).text();
	} catch {
		return "rejected";
	} finally {
		await server.close();
	}
};

const echo = async (fetch: Fetch, init: BunFetchRequestInit) => {
	const res = await fetch(`${web.url}/echo`, init);
	const { headers, body } = await res.json();
	return [
		headers["content-encoding"],
		headers["content-type"],
		body.length > 0,
	];
};
const post = (body: Bun.BodyInit, init: BunFetchRequestInit = {}) => ({
	method: "POST",
	body,
	...init,
});

const cases: Record<string, (fetch: Fetch) => Promise<unknown>> = {
	"default headers": async (fetch) => {
		const { headers } = await (await fetch(`${web.url}/echo`)).json();
		return Object.keys(headers).sort();
	},
	"content type of a string": (f) => echo(f, post("s")),
	"content type of a form": (f) => echo(f, post(new URLSearchParams("a=1"))),
	"content type of a blob": (f) =>
		echo(f, post(new Blob(["x"], { type: "text/x" }))),
	"compress: gzip": (f) =>
		echo(f, post("a".repeat(5000), { compress: "gzip" })),
	"compress: zstd with a level": (f) =>
		echo(
			f,
			post("a".repeat(5000), { compress: { encoding: "zstd", level: 3 } }),
		),
	"compress: a blob": (f) =>
		echo(f, post(new Blob(["a".repeat(5000)]), { compress: true })),
	"headers of a compressed response": async (fetch) => {
		const res = await fetch(`${web.url}/encoded/gzip`);
		await res.text();
		return [...res.headers].filter(([name]) => name.startsWith("content"));
	},
	"fields of a response and its clone": async (fetch) => {
		const res = await fetch(`${web.url}/redirect/302`);
		return [res, res.clone()].map((r) => [
			r.type,
			r.url,
			r.redirected,
			r.ok,
			r.status,
			r.statusText,
		]);
	},
	"100 redirects": (f) => redirects(f, 100),
	"130 redirects": (f) => redirects(f, 130),
	"maxRedirects, enough": (f) => redirects(f, 3, { maxRedirects: 3 }),
	"maxRedirects, exceeded": (f) => redirects(f, 4, { maxRedirects: 3 }),
	"GET with a body": (fetch) =>
		fetch(web.url, { body: "x" }).then(
			() => "accepted",
			(err) => err.name,
		),
	"idle timeout": async (fetch) => {
		const server = await startRawServer(() => {});
		const name = await fetch(server.url, { timeout: 1000 }).then(
			() => "answered",
			(err) => err.name,
		);
		await server.close();
		return name;
	},
	"stale connection, GET": (f) => stale(f, "GET"),
	"stale connection, PUT": (f) => stale(f, "PUT", "x"),
	"stale connection, DELETE": (f) => stale(f, "DELETE"),
	"stale connection, POST": (f) => stale(f, "POST", "x"),
	"Keep-Alive: timeout is respected": async (fetch) => {
		const server = await startRawServer((socket) =>
			socket.write(
				"HTTP/1.1 200 OK\r\nKeep-Alive: timeout=1\r\nContent-Length: 2\r\n\r\nok",
			),
		);
		await (await fetch(server.url)).text();
		await Bun.sleep(1300);
		await (await fetch(server.url)).text();
		const { connections } = server;
		await server.close();
		return connections;
	},
};

test.concurrent.each(Object.keys(cases))("%s", async (name) => {
	const run = cases[name] as (fetch: Fetch) => Promise<unknown>;
	const [native, viaSocks] = await Promise.all([
		run(globalThis.fetch as Fetch),
		run((url, init) => netbun(url, { ...init, proxy: socks.url })),
	]);
	expect(viaSocks).toEqual(native);
}, 20_000);

test("what cannot work through SOCKS5 throws instead of being ignored", async () => {
	const session = new Bun.FetchSession({});
	const proxy = socks.url;
	await expect(netbun(web.url, { proxy, session })).rejects.toThrow(/Session/);
	await expect(netbun(web.url, { proxy, protocol: "http2" })).rejects.toThrow(
		/http2/,
	);
	process.env.SOCKS5_PROXY = proxy;
	const viaEnv = netbun(web.url, { session });
	await expect(viaEnv).rejects.toThrow(/Session/);
	delete process.env.SOCKS5_PROXY;
	expect((await netbun(web.url, { session })).status).toBe(200);
});
