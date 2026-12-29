import { convert } from "./convert";
import { isExempt } from "./no-proxy";

/** Object form of the `proxy` option, a superset of Bun's own. */
export interface ProxyOptions {
	/** Proxy URL. Every format understood by `convert()` is accepted. */
	url: string | URL;
	/** Extra headers for the proxy (HTTP/HTTPS proxies only). */
	headers?: Bun.HeadersInit;
	/** TLS options for the connection to an HTTPS proxy (WebSocket only). */
	tls?: Bun.TLSOptions | boolean;
	/** Whether `NO_PROXY` may bypass this proxy. Defaults to `false` for SOCKS. */
	respectNoProxy?: boolean;
	/**
	 * SOCKS only: resolve the target hostname on this machine (IPv4) instead of
	 * letting the proxy do it. Default `false`, so DNS queries do not leak.
	 */
	resolveDnsLocally?: boolean;
}

/** `false`, `null` and `""` mean "connect directly, ignore the environment". */
export type ProxyInput = string | URL | ProxyOptions | false | null;

export interface SocksUpstream {
	host: string;
	port: number;
	user: string;
	password: string;
	resolveDnsLocally: boolean;
}

export type ResolvedProxy =
	/** Leave the decision to Bun: no proxy was configured. */
	| { kind: "none" }
	| { kind: "direct" }
	| { kind: "http"; options: ProxyOptions & { url: string } }
	| { kind: "socks"; upstream: SocksUpstream };

const PROTOCOLS = ["socks5:", "socks5h:", "http:", "https:"];

function tryParse(input: string): URL | null {
	if (!URL.canParse(input)) return null;
	const url = new URL(input);
	// "user:1/2@host:1080" parses as host "user" with a path. Not a proxy URL.
	return /^\/?$/.test(url.pathname) && !url.search && !url.hash ? url : null;
}

/** Turn any supported proxy notation into a URL, or throw. */
function toProxyUrl(input: string): URL {
	// A well-formed URL is taken literally; convert() is only for the notations
	// that are not URLs, such as host:port:user:pass.
	const url =
		(input.includes("://") && tryParse(input)) || tryParse(convert(input));
	if (!url) throw new Error("not a valid URL");
	if (!PROTOCOLS.includes(url.protocol)) {
		throw new Error(
			`Unsupported proxy protocol: ${url.protocol.slice(0, -1)}. Supported protocols: socks5, socks5h, http, https.`,
		);
	}
	if (!url.hostname) throw new Error("the host is missing");
	return url;
}

function decode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value; // a literal "%" in the credentials
	}
}

function toUpstream(url: URL, resolveDnsLocally: boolean): SocksUpstream {
	const user = decode(url.username);
	const password = decode(url.password);
	// RFC 1929 stores each length in a single byte.
	if (Buffer.byteLength(user) > 255 || Buffer.byteLength(password) > 255) {
		throw new Error("SOCKS5 credentials are limited to 255 bytes each");
	}
	return {
		host: url.hostname.replace(/^\[|\]$/g, ""),
		port: url.port ? Number(url.port) : 1080,
		user,
		password,
		resolveDnsLocally,
	};
}

function env(name: string): string | undefined {
	return process.env[name] || process.env[name.toLowerCase()] || undefined;
}

function proxyFromEnv(secure: boolean): string | undefined {
	const socks = env("SOCKS5_PROXY") ?? env("SOCKS_PROXY");
	if (socks) return socks;
	const value =
		env(secure ? "HTTPS_PROXY" : "HTTP_PROXY") ??
		env("ALL_PROXY") ??
		env(secure ? "HTTP_PROXY" : "HTTPS_PROXY");
	// As in curl, a scheme-less value of these variables is an HTTP proxy.
	return value && !value.includes("://") ? `http://${value}` : value;
}

/**
 * Decide how a request travels. Throws on a proxy that cannot be understood:
 * sending the request directly instead would expose the caller's address.
 */
export function resolveProxy(
	input: ProxyInput | undefined,
	target: URL,
): ResolvedProxy {
	if (input === false || input === null || input === "") {
		return { kind: "direct" };
	}

	const fromEnv = input === undefined;
	const source = fromEnv
		? proxyFromEnv(/^(https|wss):$/.test(target.protocol))
		: input;
	if (source === undefined) return { kind: "none" };

	const options: ProxyOptions =
		typeof source === "string" || source instanceof URL
			? { url: source }
			: source;
	if (!options.url) throw new Error("Invalid proxy: `url` is missing");

	try {
		const url = toProxyUrl(String(options.url));
		const { resolveDnsLocally = false, ...native } = options;
		if (url.protocol === "http:" || url.protocol === "https:") {
			return { kind: "http", options: { ...native, url: url.href } };
		}
		if ((options.respectNoProxy ?? fromEnv) && isExempt(target)) {
			return { kind: "direct" };
		}
		return { kind: "socks", upstream: toUpstream(url, resolveDnsLocally) };
	} catch (err) {
		throw new Error(
			`Invalid proxy URL "${options.url}": ${(err as Error).message}`,
		);
	}
}
