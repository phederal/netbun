import { expect, test } from "bun:test";
import * as net from "node:net";
import { socks5Connect } from "../src/socks5";
import { startSocksProxy } from "./utils/proxies";

/** Handshake against a proxy that answers with fixed bytes. */
async function handshake(replies: number[][], user = "", host = "a.test") {
	const received: Buffer[] = [];
	const server = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.on("data", (data) => {
			received.push(data);
			const reply = replies.shift();
			if (reply) socket.write(Buffer.from(reply));
			else socket.end();
		});
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	const { port } = server.address() as net.AddressInfo;
	const socket = net.connect(port, "127.0.0.1");
	await new Promise((done) => socket.once("connect", done));
	const error = await socks5Connect(socket, { user, password: "" }, host, 443)
		.then(() => null)
		.catch((err: Error) => err.message);
	const rest = await new Promise<string>((done) => {
		socket.once("data", (data) => done(data.toString()));
		setTimeout(done, 50, "");
	});
	socket.destroy();
	server.close();
	return { error, rest, received };
}

const OK = [5, 0, 0, 1, 0, 0, 0, 0, 0, 0];

test("every reply address type is consumed exactly", async () => {
	for (const reply of [
		OK,
		[5, 0, 0, 3, 3, 97, 98, 99, 0, 0],
		[5, 0, 0, 4, ...Array(18).fill(0)],
	]) {
		const { error, rest } = await handshake([
			[5, 0],
			[...reply, 104, 105],
		]);
		expect(error).toBeNull();
		expect(rest).toBe("hi"); // bytes after the reply belong to the tunnel
	}
});

test.each([
	["not SOCKS", [[72, 84]], "", /Not a SOCKS5 proxy/],
	["auth required", [[5, 2]], "", /Authentication required/],
	["no method", [[5, 255]], "user", /authentication method/],
	[
		"auth failed",
		[
			[5, 2],
			[1, 1],
		],
		"user",
		/Authentication failed/,
	],
	["closed", [[5, 0]], "", /closed the connection/],
	[
		"bad address type",
		[
			[5, 0],
			[5, 0, 0, 9],
		],
		"",
		/Malformed/,
	],
	[
		"unknown error",
		[
			[5, 0],
			[5, 77, 0, 1],
		],
		"",
		/Error 77/,
	],
] as const)("%s", async (_name, replies, user, message) => {
	const copy = replies.map((reply) => [...reply]);
	expect((await handshake(copy, user)).error).toMatch(message);
});

test("a hostname over 255 bytes is refused", async () => {
	const { error } = await handshake([[5, 0]], "", "a".repeat(256));
	expect(error).toMatch(/too long/);
});

test.each([
	"::1",
	"2001:db8::1",
	"1:2:3:4:5:6:7:8",
	"::ffff:1.2.3.4",
	"fe80::",
	"::",
	"1.2.3.4",
])("the proxy receives %s unchanged", async (host) => {
	const proxy = await startSocksProxy({ replyCode: 1 });
	const socket = net.connect(proxy.port, "127.0.0.1");
	await new Promise((done) => socket.once("connect", done));
	await socks5Connect(socket, { user: "", password: "" }, host, 80).catch(
		() => {},
	);
	const expected = net.isIPv6(host)
		? new URL(`http://[${host}]`).hostname.slice(1, -1)
		: host;
	expect(proxy.targets).toEqual([`${expected}:80`]);
	socket.destroy();
	await proxy.close();
});
