/*
 * SOCKS5 CONNECT client (RFC 1928, RFC 1929). Based on "socks", reduced to what
 * netbun needs. See THIRD_PARTY_LICENSES.
 */
import * as net from "node:net";

const REPLIES: Record<number, string> = {
	1: "General failure",
	2: "Connection not allowed by the proxy",
	3: "Network unreachable",
	4: "Host unreachable",
	5: "Connection refused",
	6: "TTL expired",
	7: "Command not supported",
	8: "Address type not supported",
};

export interface Credentials {
	user: string;
	password: string;
}

/** Ask the proxy at the other end of a connected socket for a tunnel. */
export async function socks5Connect(
	socket: net.Socket,
	{ user, password }: Credentials,
	host: string,
	port: number,
): Promise<void> {
	const reader = new Reader(socket);
	try {
		const withAuth = user !== "" || password !== "";
		socket.write(withAuth ? Buffer.of(5, 2, 0, 2) : Buffer.of(5, 1, 0));
		const [version, method] = await reader.read(2);
		if (version !== 5) throw new Error("Not a SOCKS5 proxy");
		if (method === 2 && withAuth) {
			const name = Buffer.from(user);
			const secret = Buffer.from(password);
			socket.write(
				Buffer.concat([
					Buffer.of(1, name.length),
					name,
					Buffer.of(secret.length),
					secret,
				]),
			);
			const [, status] = await reader.read(2);
			if (status !== 0) throw new Error("Authentication failed");
		} else if (method === 0xff || method === 2) {
			throw new Error(
				withAuth
					? "No accepted authentication method"
					: "Authentication required",
			);
		} else if (method !== 0) {
			throw new Error("The proxy chose an unknown authentication method");
		}

		socket.write(
			Buffer.concat([
				Buffer.of(5, 1, 0),
				encodeAddress(host),
				Buffer.of(port >> 8, port & 255),
			]),
		);
		const [, code = 1, , type] = await reader.read(4);
		if (code !== 0) throw new Error(REPLIES[code] ?? `Error ${code}`);
		// The bound address is of no use, but must be consumed exactly.
		let length = 4;
		if (type === 4) length = 16;
		else if (type === 3) length = (await reader.read(1))[0] as number;
		else if (type !== 1) throw new Error("Malformed reply");
		await reader.read(length + 2);
	} finally {
		reader.release();
	}
}

function encodeAddress(host: string): Buffer {
	if (net.isIPv4(host)) return Buffer.from([1, ...host.split(".").map(Number)]);
	if (net.isIPv6(host)) return Buffer.concat([Buffer.of(4), encodeIPv6(host)]);
	const name = Buffer.from(host);
	if (name.length > 255) throw new Error("The hostname is too long");
	return Buffer.concat([Buffer.of(3, name.length), name]);
}

function encodeIPv6(host: string): Buffer {
	// URL normalizes every notation, an embedded IPv4 address included.
	const plain = new URL(`http://[${host.replace(/%.*$/, "")}]`).hostname;
	const [head = "", tail] = plain.slice(1, -1).split("::");
	const groups = (part?: string) => (part ? part.split(":") : []);
	const left = groups(head);
	const right = groups(tail);
	const zeros = Array(8 - left.length - right.length).fill("0");
	const out = Buffer.alloc(16);
	[...left, ...zeros, ...right].forEach((group, i) => {
		out.writeUInt16BE(Number.parseInt(group, 16), i * 2);
	});
	return out;
}

/** Reads exact amounts, however the replies are split into packets. */
class Reader {
	private buffer: Buffer = Buffer.alloc(0);
	private error: Error | undefined;
	private wake = () => {};

	constructor(private readonly socket: net.Socket) {
		socket.on("data", this.onData);
		socket.on("error", this.onError);
		socket.on("close", this.onClose);
		if (socket.destroyed) this.onClose();
	}

	async read(size: number): Promise<Buffer> {
		while (this.buffer.length < size) {
			if (this.error) throw this.error;
			await new Promise<void>((resolve) => {
				this.wake = resolve;
			});
		}
		const out = this.buffer.subarray(0, size);
		this.buffer = this.buffer.subarray(size);
		return out;
	}

	/** Hand the socket over; bytes that belong to the tunnel are put back. */
	release(): void {
		this.socket.off("data", this.onData);
		this.socket.off("error", this.onError);
		this.socket.off("close", this.onClose);
		if (this.buffer.length) this.socket.unshift(this.buffer);
	}

	private onData = (chunk: Buffer) => {
		this.buffer = this.buffer.length
			? Buffer.concat([this.buffer, chunk])
			: chunk;
		this.wake();
	};
	private onError = (err: Error) => {
		this.error ??= err;
		this.wake();
	};
	private onClose = () => {
		this.onError(new Error("The proxy closed the connection"));
	};
}
