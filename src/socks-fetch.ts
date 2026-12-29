import * as http from "node:http";
import * as https from "node:https";
import type * as net from "node:net";
import { type Duplex, pipeline, Readable } from "node:stream";
import * as zlib from "node:zlib";
import { nodeTls, ProxyError, pooledAgent, SocksAgent } from "./agent";
import type { SocksUpstream } from "./proxy";

// Both defaults are those of Bun's native fetch.
const MAX_REDIRECTS = 126;
const IDLE_TIMEOUT = 300_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NULL_BODY = new Set([204, 205, 304]);
const IDEMPOTENT = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

type Body =
	| { kind: "none" }
	| { kind: "bytes"; bytes: Uint8Array }
	/** Read on demand, can be sent again. */
	| { kind: "blob"; blob: Blob }
	/** Can be sent only once. */
	| { kind: "stream"; stream: ReadableStream<Uint8Array> };

interface Hop {
	url: URL;
	method: string;
	headers: Headers;
	body: Body;
}

interface Context {
	upstream: SocksUpstream;
	tls: Record<string, unknown>;
	init: BunFetchRequestInit;
	signal: AbortSignal;
}

/** fetch() on top of node:http(s) and a SOCKS agent. */
export async function socksFetch(
	input: string | URL | Request,
	init: BunFetchRequestInit,
	upstream: SocksUpstream,
): Promise<Response> {
	const request = new Request(input as Request, init as RequestInit);
	if (init.body != null && /^(GET|HEAD)$/.test(request.method)) {
		throw new TypeError("A request with GET or HEAD cannot have a body");
	}
	if (init.protocol && !/^(http1\.1|h1)$/.test(init.protocol)) {
		throw new TypeError(`${init.protocol} does not work through a SOCKS proxy`);
	}
	const { signal } = request;
	signal.throwIfAborted();
	const context: Context = {
		upstream,
		tls: await loadFiles(nodeTls(init.tls)),
		init,
		signal,
	};

	const url = new URL(request.url);
	const headers = new Headers(request.headers);
	if (url.username || url.password) {
		if (!headers.has("authorization")) {
			const auth = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
			headers.set("authorization", `Basic ${Buffer.from(auth).toBase64()}`);
		}
		url.username = "";
		url.password = "";
	}

	const body = compressBody(
		await readBody(request, init.body, Boolean(init.compress)),
		headers,
		init.compress,
	);
	const maxRedirects = init.maxRedirects ?? MAX_REDIRECTS;
	let hop: Hop = { url, method: request.method, headers, body };
	for (let redirects = 0; ; redirects++) {
		const res = await send(hop, context);
		const { location } = res.headers;
		const isRedirect =
			REDIRECTS.has(res.statusCode as number) && location !== undefined;
		if (!isRedirect || request.redirect === "manual") {
			return toResponse(res, hop, redirects > 0, context);
		}

		res.on("error", () => {});
		if (request.redirect === "error") {
			res.destroy();
			throw new TypeError(`Unexpected redirect to ${location}`);
		}
		res.resume(); // drain, so that the connection can be reused
		if (redirects >= maxRedirects) {
			throw new TypeError(`Too many redirects (${maxRedirects})`);
		}
		hop = nextHop(hop, res.statusCode as number, location);
	}
}

/** Bun accepts Bun.file() for certificates, node:tls does not. */
async function loadFiles(
	tls: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const load = async (value: unknown): Promise<unknown> => {
		if (Array.isArray(value)) return Promise.all(value.map(load));
		return value instanceof Blob ? Buffer.from(await value.bytes()) : value;
	};
	const out = { ...tls };
	for (const name of ["ca", "cert", "key"]) {
		if (out[name] !== undefined) out[name] = await load(out[name]);
	}
	return out;
}

async function readBody(
	request: Request,
	source: unknown,
	compress: boolean,
): Promise<Body> {
	if (!request.body) return { kind: "none" };
	if (source instanceof Blob && !compress) {
		return { kind: "blob", blob: source };
	}
	if (
		source instanceof ReadableStream ||
		(typeof source === "object" &&
			source !== null &&
			Symbol.asyncIterator in source)
	) {
		return { kind: "stream", stream: request.body };
	}
	return { kind: "bytes", bytes: await request.bytes() };
}

function compressBody(
	body: Body,
	headers: Headers,
	option: BunFetchRequestInit["compress"],
): Body {
	if (!option || body.kind !== "bytes" || headers.has("content-encoding")) {
		return body;
	}
	const { encoding, level } =
		typeof option === "object"
			? option
			: { encoding: option === true ? "gzip" : option, level: undefined };
	const { constants } = zlib;
	const compress = {
		gzip: () => zlib.gzipSync(body.bytes, { level }),
		deflate: () => zlib.deflateSync(body.bytes, { level }),
		br: () =>
			zlib.brotliCompressSync(body.bytes, {
				params:
					level === undefined
						? {}
						: { [constants.BROTLI_PARAM_QUALITY]: level },
			}),
		zstd: () => Bun.zstdCompressSync(body.bytes, { level }),
	}[encoding];
	if (!compress) throw new TypeError(`Unknown compression "${encoding}"`);
	headers.set("content-encoding", encoding);
	return { kind: "bytes", bytes: compress() };
}

/** The request that follows a redirect, as defined by the Fetch standard. */
function nextHop(hop: Hop, status: number, location: string): Hop {
	const url = new URL(location, hop.url);
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new TypeError(`Redirect to unsupported protocol ${url.protocol}`);
	}
	const next: Hop = { ...hop, url, headers: new Headers(hop.headers) };
	const drop = (...names: string[]) => {
		for (const name of names) next.headers.delete(name);
	};

	const toGet =
		status === 303
			? hop.method !== "GET" && hop.method !== "HEAD"
			: (status === 301 || status === 302) && hop.method === "POST";
	if (toGet) {
		next.method = "GET";
		next.body = { kind: "none" };
		drop(
			"content-encoding",
			"content-language",
			"content-length",
			"content-location",
			"content-type",
		);
	} else if (hop.body.kind === "stream") {
		throw new TypeError("Cannot follow a redirect: the body was a stream");
	}
	if (url.origin !== hop.url.origin) drop("authorization", "cookie", "host");
	return next;
}

function requestHeaders({ url, method, headers, body }: Hop) {
	const out: Record<string, string | string[] | number> = {
		host: url.host,
		"user-agent": navigator.userAgent,
		accept: "*/*",
		"accept-encoding": "gzip, deflate, br, zstd",
		...headers.toJSON(),
	};
	// Framing is ours: a wrong length would corrupt the connection.
	delete out["content-length"];
	delete out["transfer-encoding"];
	if (body.kind === "bytes") out["content-length"] = body.bytes.byteLength;
	else if (body.kind === "blob") out["content-length"] = body.blob.size;
	else if (body.kind === "stream") out["transfer-encoding"] = "chunked";
	else if (["POST", "PUT", "PATCH"].includes(method)) out["content-length"] = 0;
	return out;
}

function send(
	hop: Hop,
	context: Context,
	retry = IDEMPOTENT.has(hop.method) && hop.body.kind !== "stream",
): Promise<http.IncomingMessage> {
	const { upstream, tls, init, signal } = context;
	const { url, method, body } = hop;
	const { promise, resolve, reject } =
		Promise.withResolvers<http.IncomingMessage>();

	const secure = url.protocol === "https:";
	// The pool cannot tell two checkServerIdentity functions apart.
	const pooled = init.keepalive !== false && !tls.checkServerIdentity;
	const req = (secure ? https : http).request({
		...(secure ? tls : {}),
		protocol: url.protocol,
		agent: pooled
			? pooledAgent(upstream, secure)
			: new SocksAgent(upstream, secure),
		host: url.hostname.replace(/^\[|\]$/g, ""),
		port: url.port || (secure ? 443 : 80),
		path: url.pathname + url.search,
		method,
		headers: requestHeaders(hop),
		abortSignal: signal,
	} as https.RequestOptions);

	const abort = () => {
		reject(signal.reason);
		req.destroy();
	};
	signal.addEventListener("abort", abort, { once: true });
	req.on("socket", (socket: net.Socket) => {
		socket.setTimeout(idleTimeout(init.timeout));
		socket.setNoDelay(true);
		if (!req.reusedSocket)
			socket.on("timeout", () => {
				socket.destroy(
					new DOMException("The connection was idle too long", "TimeoutError"),
				);
			});
	});
	req.on("error", (err) => {
		signal.removeEventListener("abort", abort);
		if (signal.aborted) reject(signal.reason);
		// The server closed an idle connection just as it was being reused.
		else if (retry && req.reusedSocket) resolve(send(hop, context, false));
		else reject(networkError(err));
	});
	req.on("response", (res) => {
		signal.removeEventListener("abort", abort);
		resolve(res);
	});

	if (body.kind === "none") req.end();
	else if (body.kind === "bytes") req.end(body.bytes);
	else {
		const stream = body.kind === "blob" ? body.blob.stream() : body.stream;
		pipeline(Readable.from(stream), req, (err) => {
			if (err) reject(signal.aborted ? signal.reason : err);
		});
	}
	return promise;
}

/** Milliseconds; 0 disables the timer. */
function idleTimeout(option: number | boolean | undefined): number {
	if (option === undefined || option === true) return IDLE_TIMEOUT;
	return Number.isFinite(option) ? Math.max(0, Number(option)) : 0;
}

function networkError(err: Error & { code?: string }): Error {
	if (err instanceof ProxyError || err instanceof DOMException) return err;
	return Object.assign(new TypeError(err.message, { cause: err }), {
		code: err.code ?? "ECONNRESET",
	});
}

function toResponse(
	res: http.IncomingMessage,
	{ url, method }: Hop,
	redirected: boolean,
	{ init, signal }: Context,
): Response {
	const status = res.statusCode as number;
	const headers = new Headers();
	for (let i = 0; i < res.rawHeaders.length; i += 2) {
		headers.append(
			res.rawHeaders[i] as string,
			res.rawHeaders[i + 1] as string,
		);
	}

	let body: ReadableStream<Uint8Array> | null = null;
	if (method === "HEAD" || NULL_BODY.has(status)) {
		res.on("error", () => {});
		res.resume();
	} else {
		const decoders =
			init.decompress === false
				? []
				: createDecoders(headers.get("content-encoding"));
		body = toWebStream(res, decoders, signal);
	}

	// The constructor only accepts 200-599, servers are less strict.
	const valid = status >= 200 && status <= 599;
	const fields = {
		type: "basic",
		url: url.href.replace(/#.*$/, ""),
		redirected,
		...(valid ? {} : { status, ok: false }),
	};
	return withFields(
		new Response(body, {
			status: valid ? status : 200,
			statusText: res.statusMessage,
			headers,
		}),
		fields,
	);
}

/** Set fields the constructor cannot, on the response and all its clones. */
function withFields(response: Response, fields: object): Response {
	for (const [name, value] of Object.entries(fields)) {
		Object.defineProperty(response, name, { value, configurable: true });
	}
	const clone = () =>
		withFields(Response.prototype.clone.call(response), fields);
	return Object.defineProperty(response, "clone", {
		value: clone,
		configurable: true,
	});
}

const DECODERS: Record<string, () => Duplex> = {
	__proto__: null as never,
	gzip: zlib.createGunzip,
	"x-gzip": zlib.createGunzip,
	deflate: zlib.createInflate,
	br: zlib.createBrotliDecompress,
	zstd: zlib.createZstdDecompress,
};

/** Decoders in the order they must run; none if any coding is unknown. */
function createDecoders(contentEncoding: string | null): Duplex[] {
	const codings = (contentEncoding ?? "")
		.split(",")
		.map((coding) => coding.trim().toLowerCase())
		.filter((coding) => coding && coding !== "identity");
	if (!codings.every((coding) => coding in DECODERS)) return [];
	return codings
		.reverse()
		.map((coding) => (DECODERS[coding] as () => Duplex)());
}

function toWebStream(
	res: http.IncomingMessage,
	decoders: Duplex[],
	signal: AbortSignal,
): ReadableStream<Uint8Array> {
	const source: Readable = decoders[decoders.length - 1] ?? res;
	let done = false;
	let onAbort = () => {};
	const finish = () => {
		done = true;
		signal.removeEventListener("abort", onAbort);
	};

	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				const fail = (err: unknown) => {
					if (done) return;
					finish();
					controller.error(err);
					res.destroy();
				};
				onAbort = () => fail(signal.reason);
				if (signal.aborted) return onAbort();
				signal.addEventListener("abort", onAbort, { once: true });

				let last: Readable = res;
				for (const decoder of decoders) last = last.pipe(decoder);
				for (const stream of [res, ...decoders]) stream.on("error", fail);
				res.on("close", () => {
					if (!res.complete) fail(new TypeError("The connection was closed"));
				});

				source.on("data", (chunk: Uint8Array) => {
					if (done) return;
					controller.enqueue(chunk);
					if ((controller.desiredSize ?? 0) <= 0) source.pause();
				});
				source.on("end", () => {
					if (done) return;
					finish();
					controller.close();
				});
			},
			pull() {
				source.resume();
			},
			cancel() {
				finish();
				res.destroy();
			},
		},
		new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 }),
	);
}
