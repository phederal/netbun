<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/phederal/netbun/main/assets/banner-dark.svg">
    <img src="https://raw.githubusercontent.com/phederal/netbun/main/assets/banner-light.svg" alt="netbun" width="720">
  </picture>
</h1>

<p align="center">
  <b><code>fetch</code> and <code>WebSocket</code> for <a href="https://bun.sh">Bun</a> with SOCKS5, HTTP and HTTPS proxies.</b><br>
  Zero dependencies. A broken proxy is an error, never a silent direct connection.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/netbun"><img src="https://img.shields.io/npm/v/netbun?style=flat-square&label=npm&labelColor=1b1a18&color=c2703d" alt="npm version"></a>
  <a href="https://bun.sh"><img src="https://img.shields.io/badge/bun-%E2%89%A5%201.5-c2703d?style=flat-square&labelColor=1b1a18" alt="Bun 1.5 or later"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-c2703d?style=flat-square&labelColor=1b1a18" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#installation">Installation</a> &nbsp;&middot;&nbsp;
  <a href="#usage">Usage</a> &nbsp;&middot;&nbsp;
  <a href="#the-proxy-option">Options</a> &nbsp;&middot;&nbsp;
  <a href="#proxy-formats">Proxy formats</a> &nbsp;&middot;&nbsp;
  <a href="#how-it-works">How it works</a>
</p>

---

Bun itself only supports HTTP and HTTPS proxies. netbun adds SOCKS5 and hands everything else to Bun's native implementation.

| Proxy | `fetch` in Bun | `WebSocket` in Bun | netbun |
| --- | --- | --- | --- |
| `http://`, `https://` | yes | yes | yes |
| `socks5://`, `socks5h://` | no | no | yes |

## Installation

```bash
bun add netbun
```

Requires Bun 1.5 or later.

## Usage

```typescript
import { fetch, WebSocket } from 'netbun';

const response = await fetch('https://api.ipify.org?format=json', {
	proxy: 'socks5://user:pass@proxy.example.com:1080',
});
console.log(await response.json());

const ws = new WebSocket('wss://echo.example.com', {
	proxy: 'socks5://user:pass@proxy.example.com:1080',
});
ws.onmessage = (event) => console.log(event.data);
```

Both accept the options of their native counterparts. Through a SOCKS5 proxy, HTTP/2, HTTP/3, `Bun.FetchSession` and subclasses of `WebSocket` are not supported and throw; `verbose` has no effect.

### Replacing the globals

```typescript
import { fetchPatch, webSocketPatch } from 'netbun';

fetchPatch();
webSocketPatch();
```

## The `proxy` option

| Value | Meaning |
| --- | --- |
| `string` or `URL` | Proxy in any [supported format](#proxy-formats) |
| `{ url, ... }` | The same, with the options below |
| `false`, `null` or `''` | Connect directly, ignoring the environment |
| not set | Use the [environment](#environment-variables) |

| Option | Meaning |
| --- | --- |
| `resolveDnsLocally` | SOCKS5: resolve the hostname on this machine (IPv4). By default the proxy does it, for `socks5://` as well as `socks5h://`, so DNS queries do not leak |
| `respectNoProxy` | Whether `NO_PROXY` may bypass this proxy. For an explicit SOCKS5 proxy the default is `false`; for HTTP and HTTPS proxies Bun's default applies, `true` |
| `headers` | HTTP and HTTPS proxies: extra headers for the proxy |
| `tls` | `WebSocket` with an HTTPS proxy: TLS options for the proxy connection |

A proxy that cannot be understood throws. netbun never falls back to a direct connection.

When a SOCKS5 proxy fails, `fetch` rejects with a `TypeError` whose `code` is `ERR_PROXY_TUNNEL`; the message contains the reason.

### Environment variables

Checked in this order, in upper or lower case:

1. `SOCKS5_PROXY`, `SOCKS_PROXY`
2. `HTTPS_PROXY` for `https:` and `wss:`, `HTTP_PROXY` for `http:` and `ws:`
3. `ALL_PROXY`
4. the other variable of step 2

`NO_PROXY` applies to proxies from the environment.

## Proxy formats

- `protocol://user:pass@host:port`
- `protocol://host:port:user:pass`
- `protocol://host:port@user:pass`

The protocol is `socks5`, `socks5h`, `http` or `https`; without one, `socks5` is assumed (`http` in `HTTP_PROXY`, `HTTPS_PROXY` and `ALL_PROXY`). Credentials are optional. IPv6 hosts are written in brackets.

`convert()` turns any of them into a standard URL:

```typescript
import { convert } from 'netbun';

convert('proxy.example.com:1080:user:pass');
// => 'socks5://user:pass@proxy.example.com:1080'

convert(['http://proxy.com:8080@admin:p/ss', 'garbage'], true); // true: skip invalid
// => ['http://admin:p%2Fss@proxy.com:8080']
```

## How it works

| | No proxy, HTTP, HTTPS | SOCKS5 |
| --- | --- | --- |
| `fetch` | Bun's native `fetch` | `node:http(s)` with a SOCKS5 agent |
| `WebSocket` | Bun's native `WebSocket` | `ws`, which is built into Bun, with the same agent |

Bun's `fetch` ignores `agent` and connects directly, which is why netbun does not pass it on. Connections through SOCKS5 are kept alive for 60 seconds and never shared between proxies. TLS is end to end between Bun and the target.

## Performance

`bun run bench` compares netbun with native Bun on local servers.

## Development

```bash
bun test ./test   # real local proxies and web servers, no network needed
bun run bench
```

## License

MIT. The SOCKS5 agent is based on [`socks-proxy-agent`, `agent-base`](https://github.com/TooTallNate/proxy-agents) and [`socks`](https://github.com/JoshGlazebrook/socks), see [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
