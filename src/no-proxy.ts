import * as net from "node:net";

/** Whether NO_PROXY exempts `url`. Same rules as Bun's own fetch. */
export function isExempt(url: URL): boolean {
	const list = process.env.no_proxy || process.env.NO_PROXY || "";
	const host = url.hostname.replace(/^\[|\]$|\.$/g, "").toLowerCase();
	const secure = url.protocol === "https:" || url.protocol === "wss:";
	const port = url.port || (secure ? "443" : "80");
	return list
		.toLowerCase()
		.split(/[\s,]+/)
		.some((entry) => entry !== "" && matches(entry, host, port));
}

function matches(entry: string, host: string, port: string): boolean {
	if (entry === "*") return true;

	const [address = "", bits] = entry.split("/");
	if (bits !== undefined) {
		const family = net.isIP(address);
		if (!family || net.isIP(host) !== family || !/^\d+$/.test(bits)) {
			return false;
		}
		if (Number(bits) > (family === 6 ? 128 : 32)) return false;
		const type = family === 6 ? "ipv6" : "ipv4";
		const block = new net.BlockList();
		block.addSubnet(address, Number(bits), type);
		return block.check(host, type);
	}

	let name = entry;
	if (!net.isIPv6(entry)) {
		// host, host:port, [v6] or [v6]:port
		const parts = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(entry);
		if (!parts || (parts[2] && parts[2] !== port)) return false;
		name = (parts[1] as string).replace(/^\[|\]$/g, "");
	}
	name = name.replace(/^\*?\./, "");
	if (!name) return false;
	return host === name || (!net.isIP(host) && host.endsWith(`.${name}`));
}
