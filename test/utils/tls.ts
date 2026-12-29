/** Self-signed certificate for localhost, *.test and 127.0.0.1. Tests only. */
export const TLS = {
	cert: await Bun.file(`${import.meta.dir}/cert.pem`).text(),
	key: await Bun.file(`${import.meta.dir}/key.pem`).text(),
};
