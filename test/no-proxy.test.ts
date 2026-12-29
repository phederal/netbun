import { afterEach, expect, test } from "bun:test";
import { isExempt } from "../src/no-proxy";
import { clearProxyEnv } from "./utils/env";

afterEach(clearProxyEnv);

test.each([
	["*", "http://any.com", true],
	["example.com", "http://example.com", true],
	["example.com", "http://api.example.com", true],
	["example.com", "http://notexample.com", false],
	[".example.com", "https://example.com", true],
	["*.example.com", "https://a.example.com", true],
	["a.com, example.com", "http://example.com", true],
	["example.com:8080", "http://example.com:8080", true],
	["example.com:8080", "http://example.com", false],
	["example.com:443", "wss://example.com", true],
	["127.0.0.1", "http://127.0.0.1:3000", true],
	["::1", "http://[::1]:3000", true],
	["[::1]:3000", "http://[::1]:3000", true],
	["10.0.0.0/8", "http://10.1.2.3", true],
	["10.0.0.0/8", "http://11.1.2.3", false],
	["fd00::/8", "http://[fd12::1]", true],
	["10.0.0.0/99", "http://10.1.2.3", false],
	["", "http://example.com", false],
] as const)("NO_PROXY=%s %s -> %p", (value, url, expected) => {
	process.env.NO_PROXY = value;
	expect(isExempt(new URL(url))).toBe(expected);
});
