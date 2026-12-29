const PROTOCOLS = ["socks5", "socks5h", "http", "https"];

// host:port, where an IPv6 host is in brackets
const ADDRESS = /^(\[[\da-f:.]+\]|[^\s:@[\]/?#]+):(\d+)$/i;
// host:port:username:password
const COLON_FORM = /^(\[[\da-f:.]+\]|[^\s:@[\]/?#]+):(\d+):([^:]*):([^:]*)$/i;
// everything that may not appear unescaped in the credentials of a URL
const UNSAFE = /[^\w.~!$&'()*+,;=:%-]/gu;

/**
 * Converts proxy URL(s) from common non-standard formats to standard URLs.
 *
 * Supported protocols: socks5, socks5h, http, https. Without a protocol,
 * socks5 is assumed. socks4 is not supported.
 *
 * Supported input formats:
 * - Standard: `[protocol://][user:pass@]host:port`
 * - Colon-separated: `[protocol://]host:port:user:pass`
 * - Inverted: `[protocol://]host:port@user:pass`
 *
 * `a:1@b:2` is ambiguous and is read as the standard format.
 *
 * @param proxyUrl - Single proxy URL or array of proxy URLs in any supported format
 * @param skipInvalid - If true and an array is passed, skips invalid URLs instead of throwing (default: false)
 * @returns Standard proxy URL(s): protocol://[user:pass@]host:port
 * @throws Error if the format is invalid (unless skipInvalid is true for arrays)
 *
 * @example
 * ```ts
 * convert("socks5://user:pass@example.com:1080")
 * // => "socks5://user:pass@example.com:1080"
 *
 * convert("example.com:1080:user:pass")
 * // => "socks5://user:pass@example.com:1080"
 *
 * convert("http://proxy.com:8080@user:pass")
 * // => "http://user:pass@proxy.com:8080"
 *
 * convert(["socks5h://proxy1.com:1080", "proxy2.com:1080:admin:p/ss"])
 * // => ["socks5h://proxy1.com:1080", "socks5://admin:p%2Fss@proxy2.com:1080"]
 * ```
 */
export function convert(proxyUrl: string, skipInvalid?: false): string;
export function convert(proxyUrl: string[], skipInvalid?: boolean): string[];
export function convert(
	proxyUrl: string | string[],
	skipInvalid = false,
): string | string[] {
	if (!Array.isArray(proxyUrl)) return convertLine(proxyUrl);

	const results: string[] = [];
	for (const url of proxyUrl) {
		try {
			results.push(convertLine(url));
		} catch (error) {
			if (!skipInvalid) throw error;
		}
	}
	return results;
}

export function convertLine(proxyUrl: string): string {
	if (!proxyUrl) throw new Error("Proxy URL cannot be empty");

	const schemeEnd = proxyUrl.indexOf("://");
	const protocol =
		schemeEnd === -1 ? "socks5" : proxyUrl.slice(0, schemeEnd).toLowerCase();
	const rest = schemeEnd === -1 ? proxyUrl : proxyUrl.slice(schemeEnd + 3);
	if (!PROTOCOLS.includes(protocol)) {
		throw new Error(
			`Unsupported proxy protocol: ${protocol}. Supported protocols: socks5, socks5h, http, https.`,
		);
	}

	// host:port
	const plain = ADDRESS.exec(rest);
	if (plain) return `${protocol}://${address(plain)}`;

	// host:port:user:pass
	const colon = COLON_FORM.exec(rest);
	if (colon) {
		const [, , , user = "", password = ""] = colon;
		return `${protocol}://${encodeAuth(user, password)}@${address(colon)}`;
	}

	// user:pass@host:port, already in URL syntax: keep existing escapes
	const lastAt = rest.lastIndexOf("@");
	const standard = lastAt !== -1 && ADDRESS.exec(rest.slice(lastAt + 1));
	if (standard) {
		const auth = rest.slice(0, lastAt);
		if (!auth || auth.startsWith(":")) throw emptyUsername();
		const escaped = auth.replace(UNSAFE, encodeURIComponent);
		return `${protocol}://${escaped}@${address(standard)}`;
	}

	// host:port@user:pass
	const firstAt = rest.indexOf("@");
	const inverted = firstAt !== -1 && ADDRESS.exec(rest.slice(0, firstAt));
	if (inverted) {
		const auth = rest.slice(firstAt + 1);
		const split = auth.indexOf(":");
		const encoded =
			split === -1
				? encodeAuth(auth)
				: encodeAuth(auth.slice(0, split), auth.slice(split + 1));
		return `${protocol}://${encoded}@${address(inverted)}`;
	}

	const port = /^(?:\[[^\]]*\]|[^:@]+):([^:@]*)(?::[^:]*:[^:]*)?$/.exec(rest);
	if (port) throw new Error(`Invalid port: ${port[1]}`);
	throw new Error(
		`Invalid proxy format: ${proxyUrl}. Expected host:port, host:port:username:password or username:password@host:port`,
	);
}

function address([, host, port]: RegExpExecArray): string {
	const number = Number(port);
	if (number < 1 || number > 65535) throw new Error(`Invalid port: ${port}`);
	return `${host}:${port}`;
}

function encodeAuth(user: string, password?: string): string {
	if (!user) throw emptyUsername();
	const name = encodeURIComponent(user);
	return password === undefined
		? name
		: `${name}:${encodeURIComponent(password)}`;
}

function emptyUsername(): Error {
	return new Error("Username cannot be empty when password is provided");
}
