/** Real proxy servers for tests and benchmarks. */
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { TLS } from "./tls";

export interface TestProxy {
	/** Proxy URL, credentials included. */
	url: string;
	port: number;
	/** "host:port" of every tunnel or forwarded request, as the client named it. */
	targets: string[];
	/** Number of client connections currently open. */
	readonly open: number;
	close(): Promise<void>;
}

interface Auth {
	user: string;
	password: string;
}

/** The proxies resolve *.test themselves; no other resolver knows the names. */
const resolveHost = (host: string) =>
	host.endsWith(".test") || host === "localhost" ? "127.0.0.1" : host;

const urlAuth = (auth?: Auth) =>
	auth
		? `${encodeURIComponent(auth.user)}:${encodeURIComponent(auth.password)}@`
		: "";

function track(server: net.Server) {
	const sockets = new Set<net.Socket>();
	server.on("connection", (socket: net.Socket) => {
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
	});
	return {
		sockets,
		async listen() {
			await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
			return (server.address() as net.AddressInfo).port;
		},
		async close() {
			const closed = new Promise<void>((done) => server.close(() => done()));
			for (const socket of sockets) socket.destroy();
			await Promise.race([closed, Bun.sleep(500)]);
		},
	};
}

function join(a: Duplex, b: Duplex) {
	a.pipe(b);
	b.pipe(a);
	for (const [from, to] of [
		[a, b],
		[b, a],
	] as const) {
		from.on("error", () => to.destroy());
		// Let everything already received reach the other side first.
		from.on("close", () => {
			if (!to.destroyed) to.end(() => to.destroy());
		});
	}
}

export interface SocksProxyOptions {
	auth?: Auth;
	/** Send every handshake reply one byte at a time. */
	fragment?: boolean;
	/** Answer CONNECT with this SOCKS5 error code. */
	replyCode?: number;
	/** Accept the connection but never answer. */
	stall?: boolean;
}

export async function startSocksProxy(
	options: SocksProxyOptions = {},
): Promise<TestProxy> {
	const targets: string[] = [];

	const reply = async (client: net.Socket, bytes: number[]) => {
		if (!options.fragment) {
			client.write(Buffer.from(bytes));
			return;
		}
		client.setNoDelay(true);
		for (const byte of bytes) {
			client.write(Buffer.from([byte]));
			await Bun.sleep(2);
		}
	};

	const serve = async (client: net.Socket) => {
		let buffer = Buffer.alloc(0);
		let wake = () => {};
		const onData = (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			wake();
		};
		client.on("data", onData);
		const take = async (size: number) => {
			while (buffer.length < size) {
				await new Promise<void>((done) => {
					wake = done;
				});
			}
			const out = buffer.subarray(0, size);
			buffer = buffer.subarray(size);
			return out;
		};
		const byte = async () => (await take(1))[0] as number;

		await take(1);
		const methods = [...(await take(await byte()))];
		if (options.stall) return;
		const method = options.auth ? 2 : 0;
		if (!methods.includes(method)) {
			await reply(client, [5, 0xff]);
			client.end();
			return;
		}
		await reply(client, [5, method]);

		if (options.auth) {
			await take(1);
			const user = (await take(await byte())).toString();
			const password = (await take(await byte())).toString();
			const ok =
				user === options.auth.user && password === options.auth.password;
			await reply(client, [1, ok ? 0 : 1]);
			if (!ok) {
				client.end();
				return;
			}
		}

		const type = (await take(4))[3];
		let host: string;
		if (type === 1) host = [...(await take(4))].join(".");
		else if (type === 3) host = (await take(await byte())).toString();
		else {
			const groups = (await take(16)).toString("hex").match(/.{4}/g) ?? [];
			host = new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1);
		}
		const port = (await take(2)).readUInt16BE();
		targets.push(`${host}:${port}`);

		if (options.replyCode) {
			await reply(client, [5, options.replyCode, 0, 1, 0, 0, 0, 0, 0, 0]);
			client.end();
			return;
		}
		const remote = net.connect(port, resolveHost(host));
		remote.on("error", () => {
			client.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
		});
		remote.on("connect", async () => {
			remote.setNoDelay(true);
			client.setNoDelay(true);
			await reply(client, [5, 0, 0, 1, 127, 0, 0, 1, 0, 0]);
			client.off("data", onData);
			if (buffer.length) remote.write(buffer);
			join(client, remote);
		});
	};

	const server = net.createServer((client) => void serve(client));
	const { sockets, listen, close } = track(server);
	const port = await listen();
	return {
		url: `socks5://${urlAuth(options.auth)}127.0.0.1:${port}`,
		port,
		targets,
		get open() {
			return sockets.size;
		},
		close,
	};
}

export async function startHttpProxy(
	options: { auth?: Auth; tls?: boolean } = {},
): Promise<TestProxy> {
	const targets: string[] = [];
	const expected =
		options.auth &&
		`Basic ${Buffer.from(`${options.auth.user}:${options.auth.password}`).toString("base64")}`;
	const allowed = (req: http.IncomingMessage) =>
		!expected || req.headers["proxy-authorization"] === expected;

	const agent = new http.Agent({ keepAlive: true });
	const onRequest: http.RequestListener = (req, res) => {
		if (!allowed(req)) {
			res.writeHead(407).end();
			return;
		}
		const url = new URL(req.url as string);
		targets.push(`${url.hostname}:${url.port || 80}`);
		const headers = { ...req.headers };
		delete headers["proxy-authorization"];
		delete headers["proxy-connection"];
		const out = http.request(
			{
				host: resolveHost(url.hostname),
				port: url.port || 80,
				path: url.pathname + url.search,
				method: req.method,
				headers,
				agent,
			},
			(incoming) => {
				res.writeHead(incoming.statusCode as number, incoming.headers);
				incoming.pipe(res);
			},
		);
		out.on("error", () => res.writeHead(502).end());
		req.pipe(out);
	};

	const server: http.Server = options.tls
		? https.createServer(TLS, onRequest)
		: http.createServer(onRequest);
	server.on("connect", (req, client) => {
		client.on("error", () => client.destroy());
		if (!allowed(req)) {
			client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
			return;
		}
		targets.push(req.url as string);
		const [host, port] = (req.url as string).split(":") as [string, string];
		const remote = net.connect(Number(port), resolveHost(host), () => {
			client.write("HTTP/1.1 200 OK\r\n\r\n");
			join(client, remote);
		});
		remote.on("error", () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
	});
	const { sockets, listen, close } = track(server);
	const port = await listen();
	return {
		url: `${options.tls ? "https" : "http"}://${urlAuth(options.auth)}127.0.0.1:${port}`,
		port,
		targets,
		get open() {
			return sockets.size;
		},
		close,
	};
}
