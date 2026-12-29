import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { WebSocket, type WebSocketInit } from "../src";
import { clearProxyEnv } from "./utils/env";
import {
	startHttpProxy,
	startSocksProxy,
	type TestProxy,
} from "./utils/proxies";
import {
	startRawServer,
	startWebServer,
	type TestServer,
} from "./utils/servers";

const auth = { user: "us er", password: "p:a@s/s%" };
const tls = { rejectUnauthorized: false };

let web: TestServer;
let secure: TestServer;
let proxies: Record<string, TestProxy>;

beforeAll(async () => {
	clearProxyEnv();
	web = startWebServer();
	secure = startWebServer({ tls: true });
	proxies = {
		socks5: await startSocksProxy(),
		"socks5 + auth": await startSocksProxy({ auth }),
		"socks5 fragmented": await startSocksProxy({ auth, fragment: true }),
		http: await startHttpProxy(),
		"http + auth": await startHttpProxy({ auth }),
		https: await startHttpProxy({ tls: true }),
		"https + auth": await startHttpProxy({ auth, tls: true }),
	};
});
beforeEach(() => {
	clearProxyEnv();
	for (const proxy of Object.values(proxies)) proxy.targets.length = 0;
});
afterEach(clearProxyEnv);
afterAll(async () => {
	for (const proxy of Object.values(proxies)) await proxy.close();
	await web.close();
	await secure.close();
});

/** Open a socket; `next()` returns the messages in order. */
async function open(url: string, init: WebSocketInit = {}) {
	const ws = new WebSocket(url, { tls, ...init } as WebSocketInit);
	const queue: unknown[] = [];
	const waiting: ((data: unknown) => void)[] = [];
	ws.onmessage = ({ data }) => {
		const take = waiting.shift();
		if (take) take(data);
		else queue.push(data);
	};
	const closed = new Promise<CloseEvent>((done) => {
		ws.addEventListener("close", done);
	});
	await new Promise<void>((done, fail) => {
		ws.onopen = () => done();
		ws.onerror = (e) => fail(new Error((e as ErrorEvent).message));
	});
	const next = () =>
		queue.length
			? Promise.resolve(queue.shift())
			: new Promise<unknown>((done) => waiting.push(done));
	const headers = JSON.parse((await next()) as string);
	return { ws, next, closed, headers };
}

describe.each([
	"socks5",
	"socks5 + auth",
	"socks5 fragmented",
	"http",
	"http + auth",
	"https",
	"https + auth",
])("%s proxy", (name) => {
	test.each(["ws", "wss"])("%s target", async (scheme) => {
		const proxy = proxies[name] as TestProxy;
		const server = scheme === "ws" ? web : secure;
		const { ws, next, closed, headers } = await open(server.wsUrl, {
			proxy: proxy.url,
			headers: { "X-Custom": "yes" },
		});
		expect(headers["x-custom"]).toBe("yes");
		expect(headers["proxy-authorization"]).toBeUndefined();
		expect(proxy.targets).toEqual([`127.0.0.1:${server.port}`]);

		ws.send("привет");
		expect(await next()).toBe("привет");
		ws.send(new Uint8Array([1, 2, 3]));
		expect([...((await next()) as Uint8Array)]).toEqual([1, 2, 3]);

		ws.send("close");
		const event = await closed;
		expect([event.code, event.reason]).toEqual([4001, "bye"]);
	});
});

describe("SOCKS5", () => {
	const proxy = () => (proxies.socks5 as TestProxy).url;

	test("4 MB messages arrive whole", async () => {
		const { ws, next } = await open(secure.wsUrl, { proxy: proxy() });
		const big = Buffer.concat(
			Array(64).fill(crypto.getRandomValues(new Uint8Array(65536))),
		);
		ws.send(big);
		expect(Buffer.from((await next()) as Buffer).equals(big)).toBe(true);
		ws.close();
	});

	/** Server that performs the handshake by hand and then sends raw bytes. */
	const rawServer = (accept: (key: string) => string, frames: Buffer[]) =>
		startRawServer(async (socket, request) => {
			const key = /sec-websocket-key: (.*)\r\n/i.exec(request)?.[1];
			if (!key) return;
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(key)}\r\n\r\n`,
			);
			for (const frame of frames) {
				await Bun.sleep(20);
				socket.write(frame);
			}
		});
	const validAccept = (key: string) =>
		new Bun.CryptoHasher("sha1")
			.update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
			.digest("base64");

	test("fragmented messages are joined", async () => {
		const server = await rawServer(validAccept, [
			Buffer.from([0x01, 3, 0x68]), // "hel" without FIN, itself split in two
			Buffer.from([0x65, 0x6c]),
			Buffer.from([0x80, 2, 0x6c, 0x6f]), // "lo" with FIN
		]);
		const ws = new WebSocket(server.url.replace("http", "ws"), {
			proxy: proxy(),
		});
		const message = await new Promise((done) => {
			ws.onmessage = (e) => done(e.data);
		});
		expect(message).toBe("hello");
		ws.terminate();
		await server.close();
	});

	test("a wrong Sec-WebSocket-Accept is refused", async () => {
		const server = await rawServer(() => "wrong", []);
		const ws = new WebSocket(server.url.replace("http", "ws"), {
			proxy: proxy(),
		});
		const event = await new Promise<Event>((done) => {
			ws.onopen = done;
			ws.onerror = done;
		});
		expect(event.type).toBe("error");
		await server.close();
	});

	test("1000 messages keep their order", async () => {
		const { ws, next } = await open(web.wsUrl, { proxy: proxy() });
		for (let i = 0; i < 1000; i++) ws.send(`m${i}`);
		for (let i = 0; i < 1000; i++) expect(await next()).toBe(`m${i}`);
		ws.close();
	});

	test("the proxy resolves names", async () => {
		const url = web.wsUrl.replace("127.0.0.1", "only-proxy-knows.test");
		const { ws } = await open(url, { proxy: proxy() });
		expect(proxies.socks5?.targets).toEqual([
			`only-proxy-knows.test:${web.port}`,
		]);
		ws.close();
	});

	test("closing releases the connection to the proxy", async () => {
		const own = await startSocksProxy();
		const { ws, closed } = await open(web.wsUrl, { proxy: own.url });
		ws.close();
		await closed;
		await Bun.sleep(100);
		expect(own.open).toBe(0);
		await own.close();
	});

	test("close() while connecting releases the connection to the proxy", async () => {
		const stalled = await startSocksProxy({ stall: true });
		const ws = new WebSocket(web.wsUrl, { proxy: stalled.url });
		ws.onerror = () => {};
		await Bun.sleep(50);
		expect(stalled.open).toBe(1);
		ws.close();
		await Bun.sleep(100);
		expect(stalled.open).toBe(0);
		await stalled.close();
	});

	test("a failure is reported with its reason", async () => {
		const locked = await startSocksProxy({ auth });
		await expect(
			open(web.wsUrl, { proxy: `socks5://bad:creds@127.0.0.1:${locked.port}` }),
		).rejects.toThrow(/SOCKS5.*auth/i);
		await expect(
			open(web.wsUrl, { proxy: "socks5://127.0.0.1:1" }),
		).rejects.toThrow(/SOCKS5/);
		await Bun.sleep(100);
		await locked.close();
	});

	test("an invalid proxy throws instead of connecting directly", () => {
		expect(
			() => new WebSocket(web.wsUrl, { proxy: "socks4://127.0.0.1:1" }),
		).toThrow(/Invalid proxy/);
	});
});

describe("environment", () => {
	test("SOCKS5_PROXY is used, proxy: false is not proxied", async () => {
		process.env.SOCKS5_PROXY = proxies.socks5?.url;
		(await open(web.wsUrl)).ws.close();
		expect(proxies.socks5?.targets).toHaveLength(1);
		(await open(web.wsUrl, { proxy: false })).ws.close();
		expect(proxies.socks5?.targets).toHaveLength(1);
	});

	test("proxy: false also ignores HTTP_PROXY", async () => {
		process.env.HTTP_PROXY = proxies.http?.url;
		(await open(web.wsUrl)).ws.close();
		expect(proxies.http?.targets).toHaveLength(1);
		(await open(web.wsUrl, { proxy: false })).ws.close();
		expect(proxies.http?.targets).toHaveLength(1);
	});

	test("NO_PROXY never bypasses an explicit SOCKS proxy", async () => {
		process.env.NO_PROXY = "127.0.0.1";
		(await open(web.wsUrl, { proxy: proxies.socks5?.url })).ws.close();
		expect(proxies.socks5?.targets).toHaveLength(1);
		expect(process.env.NO_PROXY).toBe("127.0.0.1");
		process.env.SOCKS5_PROXY = proxies.socks5?.url;
		(await open(web.wsUrl)).ws.close();
		expect(proxies.socks5?.targets).toHaveLength(1);
	});
});

describe("drop-in replacement", () => {
	test("constants, instanceof, subclasses and protocols argument", async () => {
		expect(WebSocket.OPEN).toBe(1);
		class Custom extends WebSocket {
			extra = 42;
		}
		const proxy = proxies.socks5?.url;
		expect(() => new Custom(web.wsUrl, { proxy })).toThrow(/subclass/);
		const viaSocks = await open(web.wsUrl, { proxy });
		expect(viaSocks.ws).toBeInstanceOf(WebSocket);
		viaSocks.ws.close();
		const ws = new Custom(web.wsUrl, { proxy: proxies.http?.url });
		expect(ws).toBeInstanceOf(Custom);
		expect(ws).toBeInstanceOf(WebSocket);
		expect(ws.extra).toBe(42);
		await new Promise((done) => ws.addEventListener("open", done));
		ws.close();
		const plain = new WebSocket(web.wsUrl, ["chat"]);
		plain.onerror = () => {};
		expect(plain.readyState).toBe(WebSocket.CONNECTING);
		plain.close();
	});
});
