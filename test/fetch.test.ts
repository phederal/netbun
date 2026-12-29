import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import * as zlib from "node:zlib";
import { fetch, type ProxyInput } from "../src";
import { clearProxyEnv } from "./utils/env";
import {
	startHttpProxy,
	startSocksProxy,
	type TestProxy,
} from "./utils/proxies";
import {
	COMPRESSIBLE,
	startRawServer,
	startWebServer,
	type TestServer,
} from "./utils/servers";

const auth = { user: "us er", password: "p:a@s/s%" };
const tls = { rejectUnauthorized: false };

let web: TestServer;
let secure: TestServer;
let socks: TestProxy;
let proxies: Record<string, TestProxy>;

beforeAll(async () => {
	clearProxyEnv();
	web = startWebServer();
	secure = startWebServer({ tls: true });
	socks = await startSocksProxy();
	proxies = {
		socks5: socks,
		"socks5 + auth": await startSocksProxy({ auth }),
		"socks5 fragmented": await startSocksProxy({ auth, fragment: true }),
		http: await startHttpProxy(),
		"http + auth": await startHttpProxy({ auth }),
		https: await startHttpProxy({ tls: true }),
		"https + auth": await startHttpProxy({ auth, tls: true }),
	};
});
beforeEach(clearProxyEnv);
afterEach(clearProxyEnv);
afterAll(async () => {
	for (const proxy of Object.values(proxies)) await proxy.close();
	await web.close();
	await secure.close();
});

describe.each([
	"socks5",
	"socks5 + auth",
	"socks5 fragmented",
	"http",
	"http + auth",
	"https",
	"https + auth",
])("%s proxy", (name) => {
	test.each(["http", "https"])("%s target", async (scheme) => {
		const proxy = proxies[name] as TestProxy;
		const server = scheme === "http" ? web : secure;
		proxy.targets.length = 0;
		const res = await fetch(`${server.url}/echo?q=%20a`, {
			method: "POST",
			body: "payload",
			headers: { "X-Custom": "yes" },
			proxy: proxy.url,
			tls,
		});
		const echo = await res.json();
		expect(res.status).toBe(200);
		expect(echo).toMatchObject({
			method: "POST",
			path: "/echo?q=%20a",
			body: "payload",
		});
		expect(echo.headers["x-custom"]).toBe("yes");
		expect(echo.headers["proxy-authorization"]).toBeUndefined();
		expect(proxy.targets).toEqual([`127.0.0.1:${server.port}`]);
	});
});

describe.each(["http", "https"])("SOCKS5, %s target", (scheme) => {
	let base: string;
	const get = (path: string, init = {}) =>
		fetch(base + path, { proxy: socks.url, tls, ...init });
	beforeAll(() => {
		base = scheme === "http" ? web.url : secure.url;
	});

	test.each([
		"GET",
		"POST",
		"PUT",
		"PATCH",
		"DELETE",
		"OPTIONS",
	])("%s", async (method) => {
		const body = method === "GET" ? undefined : "data";
		const echo = await (await get("/echo", { method, body })).json();
		expect(echo).toMatchObject({ method, body: body ?? "" });
	});

	test("HEAD", async () => {
		const res = await get("/bytes/1234", { method: "HEAD" });
		expect(res.headers.get("content-length")).toBe("1234");
		expect(await res.text()).toBe("");
	});

	test("POST without a body has Content-Length: 0", async () => {
		const echo = await (await get("/echo", { method: "POST" })).json();
		expect(echo.headers["content-length"]).toBe("0");
	});

	test.each(["gzip", "deflate", "br", "zstd"])("%s", async (encoding) => {
		expect(await (await get(`/encoded/${encoding}`)).text()).toBe(COMPRESSIBLE);
	});

	test("8 MB in both directions", async () => {
		const body = crypto.getRandomValues(new Uint8Array(65536));
		const big = Buffer.concat(Array(128).fill(body));
		const res = await get("/body", { method: "POST", body: big });
		expect(Buffer.from(await res.arrayBuffer()).equals(big)).toBe(true);
	});

	test("nothing is lost when the server closes after a big response", async () => {
		for (let i = 0; i < 5; i++) {
			const res = await get(`/bytes/${8 << 20}`, {
				headers: { Connection: "close" },
			});
			expect((await res.arrayBuffer()).byteLength).toBe(8 << 20);
		}
	});

	test("streamed request body", async () => {
		const body = new ReadableStream({
			async start(controller) {
				controller.enqueue("one ");
				await Bun.sleep(20);
				controller.enqueue("two");
				controller.close();
			},
		});
		const echo = await (await get("/echo", { method: "POST", body })).json();
		expect(echo.body).toBe("one two");
	});

	test("the response is streamed, not buffered", async () => {
		const res = await get("/stream");
		const started = performance.now();
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		const first = await reader.read();
		expect(Buffer.from(first.value as Uint8Array).toString()).toBe("first");
		expect(performance.now() - started).toBeLessThan(200);
		await reader.cancel();
	});

	test("repeated Set-Cookie headers", async () => {
		const res = await get("/cookies");
		expect(res.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
	});

	test("redirects follow the Fetch standard", async () => {
		const cases = [
			[301, "POST", "GET"],
			[302, "PUT", "PUT"],
			[303, "DELETE", "GET"],
			[307, "POST", "POST"],
			[308, "PATCH", "PATCH"],
		] as const;
		for (const [status, method, expected] of cases) {
			const res = await get(`/redirect/${status}`, { method, body: "x" });
			expect(res.redirected).toBe(true);
			expect(res.url).toBe(`${base}/echo`);
			expect(await res.json()).toMatchObject({
				method: expected,
				body: expected === "GET" ? "" : "x",
			});
		}
	});

	test("redirect: manual and error", async () => {
		const res = await get("/redirect/302", { redirect: "manual" });
		expect(res.status).toBe(302);
		expect(res.headers.get("location")).toBe("/echo");
		await expect(get("/redirect/302", { redirect: "error" })).rejects.toThrow();
	});

	test("abort while reading the body", async () => {
		const controller = new AbortController();
		const res = await get("/stream", { signal: controller.signal });
		const reason = new Error("enough");
		setTimeout(() => controller.abort(reason), 50);
		expect(await res.text().catch((e: unknown) => e)).toBe(reason);
	});

	test("a slow reader slows the download down", async () => {
		const res = await get(`/bytes/${64 << 20}`);
		const reader = (res.body as ReadableStream<Uint8Array>).getReader();
		let bytes = 0;
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
		}
		expect(bytes).toBe(64 << 20);
	});

	test("credentials in the URL and cross-origin redirects", async () => {
		const withAuth = base.replace("://", "://me:secret@");
		const direct = await (
			await fetch(`${withAuth}/echo`, { proxy: socks.url, tls })
		).json();
		expect(direct.headers.authorization).toBe(`Basic ${btoa("me:secret")}`);
		const other = scheme === "http" ? secure.url : web.url;
		const res = await get(`/redirect/307?to=${other}/echo`, {
			method: "POST",
			body: "x",
			headers: { Authorization: "a", Cookie: "b", "X-Keep": "c" },
		});
		const { headers, body } = await res.json();
		expect(body).toBe("x");
		expect(headers.authorization).toBeUndefined();
		expect(headers.cookie).toBeUndefined();
		expect(headers["x-keep"]).toBe("c");
	});

	test("abort while waiting closes the connection to the proxy", async () => {
		const proxy = await startSocksProxy();
		const reason = new Error("stop");
		const controller = new AbortController();
		const pending = get("/slow", {
			proxy: proxy.url,
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(reason), 100);
		expect(await pending.catch((e: unknown) => e)).toBe(reason);
		await Bun.sleep(100);
		expect(proxy.open).toBe(0);
		await proxy.close();
	});

	test("timeout while the proxy does not answer", async () => {
		const proxy = await startSocksProxy({ stall: true });
		const pending = get("/", {
			proxy: proxy.url,
			signal: AbortSignal.timeout(100),
		});
		expect(((await pending.catch((e: unknown) => e)) as Error).name).toBe(
			"TimeoutError",
		);
		await proxy.close();
	});

	test("connections are reused, but never across proxies", async () => {
		const a = await startSocksProxy();
		const b = await startSocksProxy();
		for (let i = 0; i < 5; i++) {
			await (await get("/echo", { proxy: a.url })).text();
		}
		expect(a.targets).toHaveLength(1);
		await (await get("/echo", { proxy: b.url })).text();
		expect(b.targets).toHaveLength(1);
		await a.close();
		await b.close();
	});

	test("100 parallel requests get their own answers", async () => {
		const bodies = await Promise.all(
			Array.from({ length: 100 }, async (_, i) =>
				(await get(`/echo?i=${i}`)).json(),
			),
		);
		expect(bodies.map((b) => b.path)).toEqual(
			bodies.map((_, i) => `/echo?i=${i}`),
		);
	});

	test("SOCKS failures reject with the reason", async () => {
		const refusing = await startSocksProxy({ replyCode: 5 });
		const locked = await startSocksProxy({ auth });
		const wrong = `socks5://bad:creds@127.0.0.1:${locked.port}`;
		const failure = (proxy: string) =>
			get("/", { proxy }).then(
				() => null,
				(e: Error & { code: string }) => e,
			);
		for (const [proxy, message] of [
			[refusing.url, /refused/i],
			[wrong, /auth/i],
			["socks5://127.0.0.1:1", /ECONNREFUSED|connect/i],
		] as const) {
			const err = await failure(proxy);
			expect(err).toBeInstanceOf(TypeError);
			expect(err?.code).toBe("ERR_PROXY_TUNNEL");
			expect(err?.message).toMatch(message);
			expect(err?.message).not.toContain("creds");
		}
		await refusing.close();
		await locked.close();
	});
});

describe("DNS", () => {
	test("the proxy resolves names by default", async () => {
		socks.targets.length = 0;
		for (const server of [web, secure]) {
			const url = server.url.replace("127.0.0.1", "only-proxy-knows.test");
			const res = await fetch(`${url}/echo`, { proxy: socks.url, tls });
			expect((await res.json()).headers.host).toBe(
				`only-proxy-knows.test:${server.port}`,
			);
		}
		expect(socks.targets).toEqual([
			`only-proxy-knows.test:${web.port}`,
			`only-proxy-knows.test:${secure.port}`,
		]);
	});

	test("resolveDnsLocally sends an address", async () => {
		socks.targets.length = 0;
		const proxy = { url: socks.url, resolveDnsLocally: true };
		for (const server of [web, secure]) {
			const url = server.url.replace("127.0.0.1", "localhost");
			const res = await fetch(`${url}/echo`, { proxy, tls });
			expect((await res.json()).headers.host).toBe(`localhost:${server.port}`);
		}
		expect(socks.targets).toEqual([
			`127.0.0.1:${web.port}`,
			`127.0.0.1:${secure.port}`,
		]);
	});
});

describe("TLS", () => {
	test("an unverified connection is not reused by a verifying request", async () => {
		const own = await startSocksProxy();
		const url = `${secure.url}/`;
		await (await fetch(url, { proxy: own.url, tls })).text();
		await expect(fetch(url, { proxy: own.url })).rejects.toThrow(
			/certificate/i,
		);
		await own.close();
	});

	test("Bun.file() certificates and checkServerIdentity", async () => {
		const ca = Bun.file(`${import.meta.dir}/utils/cert.pem`);
		const res = await fetch(`${secure.url}/`, {
			proxy: socks.url,
			tls: { ca },
		});
		expect(res.status).toBe(200);
		const checkServerIdentity = () => new Error("pinned");
		await expect(
			fetch(`${secure.url}/`, {
				proxy: socks.url,
				tls: { ca, checkServerIdentity },
			}),
		).rejects.toThrow("pinned");
	});

	test("certificates are verified end to end", async () => {
		const request = (init: object) =>
			fetch(`${secure.url}/`, { proxy: socks.url, ...init });
		await expect(request({})).rejects.toThrow(/certificate|self.signed/i);
		const ca = await Bun.file(`${import.meta.dir}/utils/cert.pem`).text();
		expect((await request({ tls: { ca } })).status).toBe(200);
	});
});

describe("proxy option", () => {
	const notations: ((address: string) => ProxyInput)[] = [
		(a) => a,
		(a) => `${a}:user:pass`,
		(a) => `socks5://${a}`,
		(a) => `socks5://${a}:user:pass`,
		(a) => `socks5://${a}@user:pass`,
		(a) => `socks5h://user:pass@${a}`,
		(a) => new URL(`socks5://${a}`),
		(a) => ({ url: `socks5://${a}` }),
	];
	test("accepts every notation of convert()", async () => {
		for (const notation of notations) {
			const own = await startSocksProxy();
			const proxy = notation(`127.0.0.1:${own.port}`);
			await (await fetch(`${web.url}/`, { proxy })).text();
			expect(own.targets).toHaveLength(1);
			await own.close();
		}
	});

	test("host:port:user:pass works for HTTP proxies too", async () => {
		const proxy = await startHttpProxy({
			auth: { user: "user", password: "pass" },
		});
		const res = await fetch(`${web.url}/`, {
			proxy: `http://127.0.0.1:${proxy.port}:user:pass`,
		});
		expect(res.status).toBe(200);
		expect(proxy.targets).toHaveLength(1);
		await proxy.close();
	});

	test("a user name without a password, and special characters", async () => {
		for (const [user, password, credentials] of [
			["user", "", "user"],
			["user", "1/2#3?4", "user:1/2#3?4"],
			["user", "100%", "user:100%"],
		] as const) {
			const own = await startSocksProxy({ auth: { user, password } });
			const proxy = `socks5://${credentials}@127.0.0.1:${own.port}`;
			const res = await fetch(`${web.url}/`, { proxy });
			expect(res.status).toBe(200);
			await own.close();
		}
	});

	test("an invalid proxy throws instead of connecting directly", async () => {
		for (const proxy of ["nonsense", "socks4://127.0.0.1:1", "ftp://a:1", {}]) {
			await expect(
				fetch(`${web.url}/`, { proxy: proxy as string }),
			).rejects.toThrow(/Invalid proxy/);
		}
	});

	test("Request objects keep method, headers, body and signal", async () => {
		const request = new Request(`${web.url}/echo`, {
			method: "PUT",
			body: "x",
			headers: { "X-A": "1" },
		});
		const echo = await (await fetch(request, { proxy: socks.url })).json();
		expect(echo).toMatchObject({ method: "PUT", body: "x" });
		expect(echo.headers["x-a"]).toBe("1");
		const aborted = new Request(`${web.url}/`, { signal: AbortSignal.abort() });
		await expect(fetch(aborted, { proxy: socks.url })).rejects.toThrow();
	});

	test("data: URLs are untouched", async () => {
		const res = await fetch("data:,hi", { proxy: socks.url });
		expect(await res.text()).toBe("hi");
	});
});

describe("environment", () => {
	// A fresh proxy per test: a reused connection would not be counted.
	let socks: TestProxy;
	beforeEach(async () => {
		socks = await startSocksProxy();
	});
	afterEach(() => socks.close());

	const count = async (init = {}, server = web) => {
		socks.targets.length = 0;
		await (await fetch(`${server.url}/`, { tls, ...init })).text();
		return socks.targets.length;
	};

	test.each([
		"SOCKS5_PROXY",
		"SOCKS_PROXY",
		"HTTP_PROXY",
		"http_proxy",
		"ALL_PROXY",
	])("%s", async (name) => {
		process.env[name] = socks.url;
		expect(await count()).toBe(1);
	});

	test("the variable of the scheme wins", async () => {
		process.env.HTTPS_PROXY = "http://127.0.0.1:1";
		process.env.HTTP_PROXY = socks.url;
		expect(await count()).toBe(1);
	});

	test("proxy: false and null connect directly", async () => {
		process.env.SOCKS5_PROXY = socks.url;
		expect(await count({ proxy: false })).toBe(0);
		expect(await count({ proxy: null })).toBe(0);
	});

	test("NO_PROXY applies to the environment, not to an explicit proxy", async () => {
		process.env.NO_PROXY = "127.0.0.1";
		process.env.SOCKS5_PROXY = socks.url;
		expect(await count()).toBe(0);
		expect(await count({}, secure)).toBe(0);
		const proxy = await startSocksProxy();
		await (await fetch(`${web.url}/`, { proxy: proxy.url })).text();
		await (await fetch(`${secure.url}/`, { proxy: proxy.url, tls })).text();
		expect(proxy.targets).toHaveLength(2);
		await proxy.close();
	});
});

describe("unusual HTTP responses through SOCKS5", () => {
	const answer = async (raw: string, end = false) => {
		const server = await startRawServer((socket) =>
			end ? socket.end(raw) : socket.write(raw),
		);
		try {
			const res = await fetch(`${server.url}/`, { proxy: socks.url });
			return { status: res.status, body: await res.text() };
		} finally {
			await server.close();
		}
	};

	test("interim 103 is skipped", async () => {
		expect(
			await answer(
				"HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok",
			),
		).toEqual({ status: 200, body: "ok" });
	});

	test("status 999", async () => {
		expect(
			await answer("HTTP/1.1 999 Denied\r\nContent-Length: 2\r\n\r\nno"),
		).toEqual({ status: 999, body: "no" });
	});

	test("body delimited by the end of the connection", async () => {
		expect(await answer("HTTP/1.1 200 OK\r\n\r\nuntil end", true)).toEqual({
			status: 200,
			body: "until end",
		});
	});

	test("several content codings are undone in reverse order", async () => {
		const body = zlib.brotliCompressSync(zlib.gzipSync("twice"));
		const server = await startRawServer((socket) => {
			socket.write(
				`HTTP/1.1 200 OK\r\nContent-Encoding: gzip, br\r\nContent-Length: ${body.length}\r\n\r\n`,
			);
			socket.write(body);
		});
		const res = await fetch(`${server.url}/`, { proxy: socks.url });
		expect(await res.text()).toBe("twice");
		await server.close();
	});

	test("204 and 304", async () => {
		expect(await answer("HTTP/1.1 204 No Content\r\n\r\n")).toEqual({
			status: 204,
			body: "",
		});
		expect(await answer("HTTP/1.1 304 Not Modified\r\n\r\n")).toEqual({
			status: 304,
			body: "",
		});
	});

	test("a truncated body is an error", async () => {
		await expect(
			answer("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort", true),
		).rejects.toThrow();
		await expect(
			answer(
				"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nshort\r\n",
				true,
			),
		).rejects.toThrow();
	});

	test("a kept-alive connection the server closed is replaced", async () => {
		// Every connection answers once and dies on the second request.
		const seen = new Map<number, number>();
		const server = await startRawServer((socket, _request, id) => {
			const n = (seen.get(id) ?? 0) + 1;
			seen.set(id, n);
			if (n > 1) socket.destroy();
			else socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
		});
		for (let i = 0; i < 6; i++) {
			const res = await fetch(`${server.url}/`, { proxy: socks.url });
			expect(await res.text()).toBe("ok");
		}
		// A POST may have been processed, so it is never sent twice.
		const post = { method: "POST", body: "x", proxy: socks.url };
		await expect(fetch(`${server.url}/`, post)).rejects.toThrow();
		await server.close();
	});
});
