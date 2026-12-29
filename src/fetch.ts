import { type ProxyInput, resolveProxy } from "./proxy";
import { socksFetch } from "./socks-fetch";

const nativeFetch = globalThis.fetch;

/** Options of Bun's fetch, with SOCKS5 support in `proxy`. */
export type FetchInit = Omit<BunFetchRequestInit, "proxy"> & {
	proxy?: ProxyInput;
};

/**
 * fetch with SOCKS5 support. Requests through a SOCKS proxy use node:http(s)
 * with an agent, all others are handed to Bun's native fetch.
 */
export async function fetch(
	input: string | URL | Request,
	init: FetchInit = {},
): Promise<Response> {
	const { proxy: option, ...rest } = init;
	const native = (proxy?: unknown) =>
		nativeFetch(
			input,
			(proxy === undefined ? rest : { ...rest, proxy }) as BunFetchRequestInit,
		);

	const target = input instanceof Request ? input.url : String(input);
	const url = URL.parse(target);
	// data:, blob:, file: and unix sockets never use a proxy.
	if (!url || !/^https?:$/.test(url.protocol) || init.unix) return native();

	const proxy = resolveProxy(option, url);
	// The proxy of a session takes precedence over HTTP_PROXY.
	const sessionRoute = init.session && option === undefined;
	if (proxy.kind === "none" || (sessionRoute && proxy.kind !== "socks")) {
		return native();
	}
	if (proxy.kind === "direct") return native(false);
	if (proxy.kind === "http") return native(proxy.options);
	if (init.session) {
		// Its settings cannot be read, and ignoring them would be unsafe.
		throw new TypeError(
			"Bun.FetchSession does not work with a SOCKS proxy. Pass `tls` with the request instead",
		);
	}
	return socksFetch(input, rest as BunFetchRequestInit, proxy.upstream);
}

/** No-op: a preconnected socket would bypass the proxy. */
fetch.preconnect = function preconnect(_url: string | URL): void {};
