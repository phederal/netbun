import { afterAll, beforeAll, expect, test } from "bun:test";
import { clearProxyEnv } from "./utils/env";
import { startSocksProxy, type TestProxy } from "./utils/proxies";
import { startWebServer, type TestServer } from "./utils/servers";

let web: TestServer;
let secure: TestServer;
let socks: TestProxy;

beforeAll(async () => {
	clearProxyEnv();
	web = startWebServer();
	secure = startWebServer({ tls: true });
	socks = await startSocksProxy();
});
afterAll(async () => {
	await socks.close();
	await web.close();
	await secure.close();
});

async function run(code: string) {
	const started = performance.now();
	const child = Bun.spawn([process.execPath, "-e", code], {
		cwd: `${import.meta.dir}/..`,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	await child.exited;
	return { out: out.trim(), err, ms: performance.now() - started };
}

test("the process exits by itself although connections are kept alive", async () => {
	const { out, err, ms } = await run(`
		import { fetch, WebSocket } from "./src";
		const proxy = "${socks.url}", tls = { rejectUnauthorized: false };
		for (const url of ["${web.url}", "${secure.url}"])
			await (await fetch(url, { proxy, tls })).text();
		const ws = new WebSocket("${web.wsUrl}", { proxy });
		ws.onmessage = () => ws.close();
		ws.onclose = () => console.log("done");
	`);
	expect(err).toBe("");
	expect(out).toBe("done");
	expect(ms).toBeLessThan(5000);
});

test("a proxy that never answers does not hold the process after an abort", async () => {
	const stalled = await startSocksProxy({ stall: true });
	const { out, ms } = await run(`
		import { fetch } from "./src";
		const signal = AbortSignal.timeout(100);
		await fetch("${web.url}", { proxy: "${stalled.url}", signal })
			.catch((e) => console.log(e.name));
	`);
	expect(out).toBe("TimeoutError");
	expect(ms).toBeLessThan(5000);
	await stalled.close();
}, 40_000);

test("fetchPatch and webSocketPatch replace the globals", async () => {
	socks.targets.length = 0;
	const { out, err } = await run(`
		import { fetchPatch, webSocketPatch } from "./src";
		fetchPatch(); webSocketPatch();
		const proxy = "${socks.url}";
		await (await fetch("${web.url}", { proxy })).text();
		const ws = new WebSocket("${web.wsUrl}", { proxy });
		ws.onmessage = () => { console.log("done"); ws.close(); };
	`);
	expect(err).toBe("");
	expect(out).toBe("done");
	expect(socks.targets).toHaveLength(2);
});
