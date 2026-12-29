/** Real web servers for tests and benchmarks. */
import * as net from "node:net";
import * as zlib from "node:zlib";
import { TLS } from "./tls";

export interface TestServer {
	port: number;
	/** http(s)://127.0.0.1:port */
	url: string;
	/** ws(s)://127.0.0.1:port/ws */
	wsUrl: string;
	close(): Promise<void>;
}

export const COMPRESSIBLE = "netbun ".repeat(5000);

const encoders: Record<string, (data: string) => Uint8Array> = {
	gzip: zlib.gzipSync,
	deflate: zlib.deflateSync,
	br: zlib.brotliCompressSync,
	zstd: Bun.zstdCompressSync,
};

/**
 * HTTP + WebSocket server:
 *
 * - `/echo` describes the request as JSON, `/body` returns its body
 * - `/status/N`, `/redirect/N?to=`, `/encoded/NAME`, `/bytes/N`
 * - `/stream` sends "first", then "second" after 300 ms
 * - `/slow` answers after 10 seconds, `/cookies` sets two cookies
 * - `/ws` echoes messages; "close" closes with 4001/"bye"
 */
export function startWebServer(options: { tls?: boolean } = {}): TestServer {
	const server = Bun.serve<{ headers: Record<string, string> }>({
		port: 0,
		hostname: "127.0.0.1",
		tls: options.tls ? TLS : undefined,
		idleTimeout: 60,
		async fetch(req, srv) {
			const url = new URL(req.url);
			const [, route, arg = ""] = url.pathname.split("/");
			const headers = Object.fromEntries(req.headers);
			switch (route) {
				case "ws":
					return srv.upgrade(req, { data: { headers } })
						? undefined
						: new Response("upgrade expected", { status: 400 });
				case "echo":
					return Response.json({
						method: req.method,
						path: url.pathname + url.search,
						headers,
						body: await req.text(),
					});
				case "body":
					return new Response(await req.arrayBuffer());
				case "status":
					return new Response(null, { status: Number(arg) });
				case "redirect":
					return new Response(null, {
						status: Number(arg),
						headers: { Location: url.searchParams.get("to") ?? "/echo" },
					});
				case "encoded":
					return new Response(encoders[arg]?.(COMPRESSIBLE) as BodyInit, {
						headers: { "Content-Encoding": arg },
					});
				case "bytes":
					return new Response(new Uint8Array(Number(arg)).fill(97));
				case "cookies":
					return new Response("ok", {
						headers: [
							["Set-Cookie", "a=1"],
							["Set-Cookie", "b=2"],
						],
					});
				case "stream":
					return new Response(
						new ReadableStream({
							async start(controller) {
								controller.enqueue("first");
								await Bun.sleep(300);
								controller.enqueue("second");
								controller.close();
							},
						}),
					);
				case "slow":
					await Bun.sleep(10_000);
					return new Response("late");
				default:
					return new Response("ok");
			}
		},
		websocket: {
			maxPayloadLength: 64 * 1024 * 1024,
			perMessageDeflate: true,
			open(ws) {
				ws.send(JSON.stringify(ws.data.headers));
			},
			message(ws, message) {
				if (message === "close") ws.close(4001, "bye");
				else ws.send(message);
			},
		},
	});
	const s = options.tls ? "s" : "";
	return {
		port: server.port as number,
		url: `http${s}://127.0.0.1:${server.port}`,
		wsUrl: `ws${s}://127.0.0.1:${server.port}/ws`,
		close: () => server.stop(true),
	};
}

/** Server that answers each request with fixed bytes, for odd responses. */
export async function startRawServer(
	respond: (socket: net.Socket, request: string, connection: number) => void,
): Promise<Omit<TestServer, "wsUrl"> & { readonly connections: number }> {
	const sockets = new Set<net.Socket>();
	let connections = 0;
	const server = net.createServer((socket) => {
		const id = ++connections;
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		socket.on("data", (data) => respond(socket, data.toString("latin1"), id));
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as net.AddressInfo;
	return {
		port,
		url: `http://127.0.0.1:${port}`,
		get connections() {
			return connections;
		},
		async close() {
			for (const socket of sockets) socket.destroy();
			server.close();
		},
	};
}
