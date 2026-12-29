import WsWebSocket from "ws";
import { nodeTls, SocksAgent } from "./agent";
import { type ProxyInput, resolveProxy, type SocksUpstream } from "./proxy";

const NativeWebSocket = globalThis.WebSocket;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
	? Omit<T, K>
	: never;

/** Options of Bun's WebSocket, with SOCKS5 support in `proxy`. */
export type WebSocketInit = DistributiveOmit<Bun.WebSocketOptions, "proxy"> & {
	proxy?: ProxyInput;
};

/**
 * Run `create` with NO_PROXY hidden: Bun's WebSocket ignores `respectNoProxy`
 * and would silently connect directly. The variables are read inside the
 * constructor, so no other code can observe the change.
 */
function ignoringNoProxy<T>(create: () => T): T {
	const saved = ["NO_PROXY", "no_proxy"].map(
		(name) => [name, process.env[name]] as const,
	);
	for (const [name] of saved) delete process.env[name];
	try {
		return create();
	} finally {
		for (const [name, value] of saved) {
			if (value !== undefined) process.env[name] = value;
		}
	}
}

/** The global WebSocket takes no agent, the one of the ws package does. */
function connectSocks(
	url: string | URL,
	init: Record<string, unknown>,
	upstream: SocksUpstream,
): WebSocket {
	const { protocol, protocols = protocol, headers, tls, ...rest } = init;
	const list =
		headers instanceof Headers || Array.isArray(headers)
			? Object.fromEntries(headers as Iterable<[string, string]>)
			: headers;
	const closed = new AbortController();
	const secure = /^(wss|https):/i.test(String(url));
	const ws = new WsWebSocket(url, protocols as string[] | undefined, {
		...rest,
		...nodeTls(tls),
		headers: list as Record<string, string> | undefined,
		agent: new SocksAgent(upstream, secure, { signal: closed.signal }),
	});
	// Closing while still connecting must not leave the connection behind.
	ws.addEventListener("close", () => closed.abort(), { once: true });
	return ws as unknown as WebSocket;
}

function connect(
	url: string | URL,
	options: string | string[] | WebSocketInit | undefined,
	target: NewableFunction,
): WebSocket {
	const { proxy: option, ...rest } = (
		typeof options === "string" || Array.isArray(options)
			? { protocols: options }
			: (options ?? {})
	) as Record<string, unknown> & { proxy?: ProxyInput };
	const native = (proxy?: unknown): WebSocket =>
		Reflect.construct(
			NativeWebSocket,
			[url, proxy === undefined ? rest : { ...rest, proxy }],
			target,
		);

	if (!URL.canParse(String(url))) return native();
	const proxy = resolveProxy(option, new URL(url));
	if (proxy.kind === "none" || proxy.kind === "direct") return native();
	if (proxy.kind === "http") {
		return proxy.options.respectNoProxy === false
			? ignoringNoProxy(() => native(proxy.options))
			: native(proxy.options);
	}
	if (target !== NativeWebSocket) {
		throw new TypeError("A subclass of WebSocket cannot use a SOCKS proxy");
	}
	return connectSocks(url, rest, proxy.upstream);
}

export interface WebSocketConstructor
	extends Omit<typeof NativeWebSocket, "prototype"> {
	new (
		url: string | URL,
		options?: string | string[] | WebSocketInit,
	): WebSocket;
	readonly prototype: WebSocket;
}

/**
 * WebSocket with SOCKS5 support. Connections through a SOCKS proxy use the ws
 * package, all others are Bun's native WebSocket.
 */
export const WebSocket = new Proxy(NativeWebSocket, {
	construct: (target, [url, options], newTarget) =>
		connect(
			url,
			options,
			(newTarget as unknown) === WebSocket ? target : newTarget,
		),
	get: (target, name) =>
		name === Symbol.hasInstance
			? (value: unknown) =>
					value instanceof target || value instanceof WsWebSocket
			: Reflect.get(target, name),
}) as unknown as WebSocketConstructor;

export type WebSocket = InstanceType<typeof NativeWebSocket>;
