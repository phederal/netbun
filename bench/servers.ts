/** Runs the servers in their own process, so they do not skew the client. */
import { startHttpProxy, startSocksProxy } from "../test/utils/proxies";
import { startWebServer } from "../test/utils/servers";

const web = startWebServer();
const secure = startWebServer({ tls: true });
const socks = await startSocksProxy();
const http = await startHttpProxy();

export interface BenchServers {
	http: string;
	https: string;
	ws: string;
	wss: string;
	socksProxy: string;
	httpProxy: string;
}

process.send?.({
	http: web.url,
	https: secure.url,
	ws: web.wsUrl,
	wss: secure.wsUrl,
	socksProxy: socks.url,
	httpProxy: http.url,
} satisfies BenchServers);
