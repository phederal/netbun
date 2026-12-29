/*
 * http.Agent that connects through a SOCKS5 proxy. Based on "socks-proxy-agent"
 * and "agent-base". See THIRD_PARTY_LICENSES.
 */
import * as dns from "node:dns/promises";
import * as https from "node:https";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import * as tls from "node:tls";
import type { SocksUpstream } from "./proxy";
import { socks5Connect } from "./socks5";

const CONNECT_TIMEOUT = 30_000;
const IDLE_TIMEOUT = 60_000;
const MAX_IDLE_AGENTS = 256;

/** The proxy refused, failed or could not be reached. */
export class ProxyError extends TypeError {
	code = "ERR_PROXY_TUNNEL";
}

interface AgentOptions {
	keepAlive?: boolean;
	/** Gives up connecting. Requests can also pass their own as `abortSignal`. */
	signal?: AbortSignal;
}

type Target = tls.ConnectionOptions & { abortSignal?: AbortSignal };

/** Serves either http or https, so the two never have to be told apart. */
export class SocksAgent extends https.Agent {
	constructor(
		private readonly upstream: SocksUpstream,
		private readonly secure: boolean,
		private readonly settings: AgentOptions = {},
	) {
		super({ keepAlive: settings.keepAlive ?? false });
		Object.assign(this, {
			protocol: secure ? "https:" : "http:",
			defaultPort: secure ? 443 : 80,
		});
		this.on("free", (socket: net.Socket) => socket.setTimeout(IDLE_TIMEOUT));
	}

	override createConnection(
		options: object,
		callback?: (err: Error | null, stream: Duplex) => void,
	): undefined {
		const done = callback as (err: Error | null, stream?: Duplex) => void;
		this.connect(options as Target).then((socket) => done(null, socket), done);
	}

	private async connect(target: Target): Promise<net.Socket> {
		const { upstream } = this;
		const { abortSignal = this.settings.signal, ...options } = target;
		const host = options.host as string;

		const raw = net.connect({ host: upstream.host, port: upstream.port });
		let socket = raw;
		const give = (err: Error) => {
			socket.destroy(err);
			raw.destroy(err);
		};
		const abort = () => give(abortSignal?.reason);
		const timer = setTimeout(
			() => give(new Error("Connection timed out")),
			CONNECT_TIMEOUT,
		);
		raw.on("error", () => {}); // never without a listener between two steps
		abortSignal?.addEventListener("abort", abort, { once: true });
		try {
			if (abortSignal?.aborted) throw abortSignal.reason;
			try {
				await ready(raw, "connect");
				raw.setNoDelay(true);
				const name = await this.resolve(host);
				await socks5Connect(raw, upstream, name, Number(options.port));
			} catch (err) {
				const address = `${upstream.host}:${upstream.port}`;
				throw new ProxyError(
					`SOCKS5 proxy ${address}: ${(err as Error)?.message ?? err}`,
				);
			}
			if (!this.secure) return raw;

			socket = tls.connect({
				...options,
				path: undefined,
				port: undefined,
				servername: options.servername || (net.isIP(host) ? "" : host),
				socket: raw,
			});
			socket.on("error", () => {});
			await ready(socket, "secureConnect");
			return socket;
		} catch (err) {
			give(err as Error);
			throw err;
		} finally {
			clearTimeout(timer);
			abortSignal?.removeEventListener("abort", abort);
		}
	}

	private async resolve(host: string): Promise<string> {
		if (!this.upstream.resolveDnsLocally || net.isIP(host)) return host;
		// Many proxies have no IPv6.
		return (await dns.lookup(host, { family: 4 })).address;
	}
}

function ready(socket: net.Socket, event: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onClose = () => reject(new Error("The connection was closed"));
		socket.once("error", reject);
		socket.once("close", onClose);
		socket.once(event, () => {
			socket.off("error", reject);
			socket.off("close", onClose);
			resolve();
		});
	});
}

const agents = new Map<string, SocksAgent>();

/** Keep-alive agent shared by all requests through the same proxy. */
export function pooledAgent(
	upstream: SocksUpstream,
	secure: boolean,
): SocksAgent {
	const { host, port, user, password, resolveDnsLocally } = upstream;
	const key = `${secure}|${resolveDnsLocally}|${host}|${port}|${user.length}|${user}|${password}`;
	let agent = agents.get(key);
	if (!agent) {
		if (agents.size >= MAX_IDLE_AGENTS) {
			for (const [k, a] of agents) if (isIdle(a)) agents.delete(k);
		}
		agent = new SocksAgent(upstream, secure, { keepAlive: true });
		agents.set(key, agent);
	}
	return agent;
}

function isIdle(agent: SocksAgent): boolean {
	return [agent.sockets, agent.freeSockets, agent.requests].every(
		(group) => Object.keys(group).length === 0,
	);
}

/** Bun's TLS options as node:tls expects them. */
export function nodeTls(tls: unknown): Record<string, unknown> {
	if (!tls || typeof tls !== "object") return {};
	const { serverName, ...rest } = tls as Record<string, unknown>;
	return serverName ? { ...rest, servername: serverName } : rest;
}
