/** Proxy variables of the machine (or .env) must not influence the tests. */
export function clearProxyEnv(): void {
	for (const name of Object.keys(process.env)) {
		if (/_proxy$/i.test(name)) delete process.env[name];
	}
}
