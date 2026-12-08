/**
 * Shared HTTP + article-page parsing for dsh-scihub.
 *
 * `node:https` instead of `fetch` on purpose: the Sci-Hub PDF CDN
 * (sci.bban.top) answers `fetch()` with an abort/timeout, while a plain
 * node:https request returns the PDF. Keep it that way.
 *
 * No dependencies — `node:` builtins only.
 */
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';

export const USER_AGENT =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
export const PAGE_TIMEOUT_MS = 20000;
export const PDF_TIMEOUT_MS = 120000;
export const MAX_BYTES = 150 * 1024 * 1024;

/**
 * Proxy configured in the plugin settings. `httpGet` has ~10 call sites, so
 * rather than threading one more option through every signature the resolved
 * config is set once at apply() time. Direct library/script callers get the
 * standard environment variables instead.
 */
let configuredProxy = '';
export function setProxy(value) {
	configuredProxy = String(value || '');
}

/** Numeric form of the private/reserved IPv4 octet rules shared by dotted and mapped forms. */
function isPrivateIPv4(a, b, c, d) {
	if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && (b === 168 || b === 0)) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	if (a === 198 && (b === 18 || b === 19 || b === 51)) return true;
	if (a === 203 && b === 0) return true;
	return false;
}

/**
 * Whether a hostname is a literal loopback / private / link-local address.
 * DNS names that resolve into the private range are out of scope here — the
 * direct targets of an SSRF pivot (cloud metadata, the DSH local API, LAN
 * hosts) are all addressed by literal IP in practice.
 */
export function isPrivateHost(hostname) {
	const h = String(hostname || '').toLowerCase().replaceAll('[', '').replaceAll(']', '');
	if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
	const p = h.split('.');
	if (p.length === 4 && p.every((x) => /^\d{1,3}$/.test(x))) {
		const a = Number(p[0]);
		const b = Number(p[1]);
		const c = Number(p[2]);
		const d = Number(p[3]);
		return isPrivateIPv4(a, b, c, d);
	}
	if (h === '::1' || h === '::') return true;
	// IPv4-mapped IPv6: ::ffff:a.b.c.d (dotted) or ::ffff:7f00:1 (hex groups).
	// Both address the same IPv4 destination; classify the embedded address
	// numerically so the hex form cannot bypass the dotted-decimal prefix list.
	if (h.startsWith('::ffff:')) {
		const rest = h.slice('::ffff:'.length);
		if (rest.includes('.') && net.isIP(rest) === 4) {
			const q = rest.split('.');
			return isPrivateIPv4(Number(q[0]), Number(q[1]), Number(q[2]), Number(q[3]));
		} else {
			const groups = rest.split(':').filter(Boolean);
			if (groups.length > 0 && groups.length <= 8 && groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) {
				const bytes = [];
				for (const g of groups) {
					const n = parseInt(g, 16);
					bytes.push((n >> 8) & 0xff, n & 0xff);
				}
				while (bytes.length < 4) bytes.unshift(0);
				const last = bytes.slice(-4);
				return isPrivateIPv4(last[0], last[1], last[2], last[3]);
			}
		}
	}
	for (const pre of ['fc', 'fd', 'fe8', 'fe9', 'fea', 'feb']) {
		if (h.startsWith(pre)) return true;
	}
	return false;
}

/**
 * Guard a URL that came out of untrusted remote content: a redirect target or a
 * PDF link scraped from an article page. It must be http(s), and it may not
 * pivot into the local network on a *different* host than the one that produced
 * it. Pointing back at the same host is fine (the offline tests' loopback mirror
 * serves both the page and the PDF), as is any public host (Sci-Hub pages
 * legitimately embed PDFs from a CDN on another domain).
 */
export function assertSafeDerivedUrl(candidate, sourceHost) {
	const url = typeof candidate === 'string' ? new URL(candidate) : candidate;
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new Error(`refusing non-http(s) URL derived from a remote response: ${url.protocol}`);
	}
	if (isPrivateHost(url.hostname) && url.host.toLowerCase() !== String(sourceHost || '').toLowerCase()) {
		throw new Error(`refusing to follow a remote response into the local network: ${url.host}`);
	}
	return url.href;
}

/**
 * Build the options to forward to a redirect target. Pure: the input object
 * and its headers are never mutated.
 *
 * 301/302/303 downgrade to GET and drop the body (the classic browser rule);
 * 307/308 keep the original method/body. Credential-like headers are stripped
 * only when the redirect crosses a host boundary — a same-host redirect stays
 * byte-compatible with the original request, which is what the existing tests
 * and legitimate in-site auth flows rely on.
 */
export function sanitizeRedirectOptions(options = {}, { sameHost = false, status = 0 } = {}) {
	const next = { ...options };
	if (status === 301 || status === 302 || status === 303) {
		next.method = 'GET';
		next.body = undefined;
	}
	if (!sameHost && options.headers) {
		const headers = {};
		for (const [key, value] of Object.entries(options.headers)) {
			const lower = key.toLowerCase();
			if (
				lower === 'cookie' ||
				lower === 'authorization' ||
				lower === 'proxy-authorization' ||
				lower === 'remix-userid' ||
				lower === 'remix-userkey' ||
				/^x-/i.test(key)
			) continue;
			headers[key] = value;
		}
		next.headers = headers;
	}
	return next;
}

/** Whether two URL strings point at different hosts (case-insensitive). */
export function isForeignRedirect(responseUrl, targetUrl) {
	try {
		return new URL(responseUrl).host.toLowerCase() !== new URL(targetUrl).host.toLowerCase();
	} catch {
		return true;
	}
}

// ── proxy ────────────────────────────────────────────────────────────────────

function envProxy(target) {
	const specific = target.protocol === 'https:'
		? process.env.HTTPS_PROXY || process.env.https_proxy
		: process.env.HTTP_PROXY || process.env.http_proxy;
	return specific || process.env.ALL_PROXY || process.env.all_proxy || '';
}

function noProxyMatches(host) {
	const raw = process.env.NO_PROXY || process.env.no_proxy || '';
	const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
	return raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).some((entry) => {
		const e = entry.replace(/^\./, '').replace(/:\d+$/, '');
		return e === '*' || h === e || h.endsWith(`.${e}`);
	});
}

/**
 * Pick the proxy for this request, or null for a direct connection.
 * An explicitly configured proxy (plugin config or `options.proxy`) wins; a
 * proxy taken from the environment never intercepts literal local/private
 * targets, which keeps the offline loopback mirrors working on machines that
 * happen to have HTTP_PROXY set.
 */
export function resolveProxyUrl(target, explicit = '') {
	const configured = String(explicit || '');
	const raw = configured || (!isPrivateHost(target.hostname) ? envProxy(target) : '');
	if (!raw || noProxyMatches(target.host)) return null;
	try {
		const proxy = new URL(raw.includes('://') ? raw : `http://${raw}`);
		if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return null;
		return proxy;
	} catch {
		return null;
	}
}

/**
 * A `createConnection` for the http/https client that first opens a CONNECT
 * tunnel through the proxy. For https targets the tunnelled socket is wrapped
 * in TLS here; `agent: false` makes the client use it as-is (it would otherwise
 * try a second handshake / its own socket pool).
 */
function tunnelConnection(proxy, target, timeoutMs, signal) {
	const port = target.port || (target.protocol === 'https:' ? 443 : 80);
	const authority = `${target.hostname}:${port}`;
	const client = proxy.protocol === 'https:' ? https : http;
	return (_options, callback) => {
		const headers = { Host: authority };
		if (proxy.username) {
			const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
			headers['Proxy-Authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
		}
		const req = client.request({
			hostname: proxy.hostname,
			port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
			method: 'CONNECT',
			path: authority,
			headers,
			agent: false,
			signal,
		});
		req.once('connect', (res, socket, head) => {
			// The CONNECT request is over; its timeout must not kill a long PDF
			// download that shares this socket from here on.
			req.setTimeout(0);
			socket.setTimeout(0);
			if (res.statusCode !== 200) {
				socket.destroy();
				callback(new Error(`proxy CONNECT failed: HTTP ${res.statusCode}`));
				return;
			}
			if (head && head.length) socket.unshift(head);
			if (target.protocol === 'https:') {
				const secure = tls.connect({ socket, servername: target.hostname }, () => callback(null, secure));
				secure.once('error', callback);
			} else {
				callback(null, socket);
			}
		});
		req.once('error', callback);
		req.setTimeout(timeoutMs, () => req.destroy(new Error(`proxy CONNECT timeout after ${timeoutMs} ms`)));
		req.end();
	};
}

/**
 * GET a URL following redirects. No `accept-encoding` is sent, so the response
 * is always identity-encoded and needs no decompression. `signal` is handed to
 * the native request (Node >= 15), which removes its own abort listener when
 * the request settles — a hand-rolled addEventListener would pile one up per
 * call and trip MaxListenersExceededWarning on a 50-item batch.
 */
export function httpGet(url, options = {}, redirectsLeft = 5) {
	const {
		referer,
		accept = '*/*',
		timeoutMs = PAGE_TIMEOUT_MS,
		signal,
		method = 'GET',
		headers: extraHeaders,
		body,
	} = options;
	return new Promise((resolvePromise, reject) => {
		let parsed;
		try {
			parsed = new URL(url);
		} catch {
			reject(new Error(`invalid URL: ${url}`));
			return;
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			reject(new Error(`unsupported URL scheme: ${parsed.protocol}`));
			return;
		}
		const client = parsed.protocol === 'http:' ? http : https;
		const proxy = resolveProxyUrl(parsed, options.proxy !== undefined ? options.proxy : configuredProxy);
		// `agent: false` would make Node build a *plain* one-off Agent that throws
		// away our createConnection, so hand it a real Agent with the tunnel
		// installed explicitly. No proxy → no agent option → normal global agent.
		let agent;
		if (proxy) {
			agent = new client.Agent({ keepAlive: false });
			agent.createConnection = tunnelConnection(proxy, parsed, timeoutMs, signal);
		}
		// With no extra headers this object is identical to the old literal, so
		// the legacy GET path sends exactly the same bytes as before.
		const mergedHeaders = {
			'user-agent': USER_AGENT,
			accept,
			'accept-language': 'en-US,en;q=0.9',
			...(referer ? { referer } : {}),
			...(extraHeaders || {}),
		};
		const requestOptions = {
			headers: mergedHeaders,
			timeout: timeoutMs,
			signal,
			...(agent ? { agent } : {}),
		};
		let request;
		const onResponse = (response) => {
			const status = response.statusCode || 0;
			const location = response.headers.location;
			if (status >= 300 && status < 400 && location && redirectsLeft > 0) {
				response.resume();
				let next;
				try {
					next = assertSafeDerivedUrl(new URL(location, parsed), parsed.host);
				} catch (error) {
					reject(error);
					return;
				}
				const sameHost = new URL(next).host.toLowerCase() === parsed.host.toLowerCase();
				resolvePromise(httpGet(next, sanitizeRedirectOptions(options, { sameHost, status }), redirectsLeft - 1));
				return;
			}
			const chunks = [];
			let total = 0;
			response.on('data', (chunk) => {
				total += chunk.length;
				if (total > MAX_BYTES) {
					request.destroy(new Error(`response exceeds ${MAX_BYTES} bytes`));
					return;
				}
				chunks.push(chunk);
			});
			response.on('end', () =>
				resolvePromise({ status, headers: response.headers, body: Buffer.concat(chunks), url: parsed.href })
			);
			response.on('error', reject);
		};
		if (method === 'GET') {
			request = client.get(parsed, requestOptions, onResponse);
		} else {
			request = client.request(parsed, { ...requestOptions, method }, onResponse);
			if (body === undefined || body === null) request.end();
			else request.end(body);
		}
		request.on('timeout', () => request.destroy(new Error(`timeout after ${timeoutMs} ms`)));
		request.on('error', reject);
		if (agent) request.on('close', () => agent.destroy());
	});
}

export function isPdf(buf) {
	return buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

/**
 * A response that declares more bytes than it delivered was cut short. A PDF
 * with a valid `%PDF-` header can still be truncated, so every download path
 * must check this before saving — otherwise half a file looks like a success.
 */
export function truncationReason(response) {
	const declared = Number(response.headers && response.headers['content-length']);
	if (Number.isFinite(declared) && declared > 0 && response.body.length < declared) {
		return `truncated: got ${response.body.length} of ${declared} bytes`;
	}
	return null;
}

export function contentType(response) {
	const type = response.headers['content-type'];
	return Array.isArray(type) ? type[0] : type || 'unknown type';
}

export function errorMessage(error) {
	if (!error) return 'unknown error';
	if (error.code) return `${error.code} ${error.message}`;
	return error.message || String(error);
}

/**
 * The PDF URL an article page embeds. Sci-Hub emits
 *   <embed type="application/pdf" src="https://sci.bban.top/pdf/<doi>.pdf#view=FitH" id="pdf">
 * and a save button with a JSON-escaped copy of the same URL (`\\/`).
 */
export function findPdfUrl(html, pageUrl) {
	const patterns = [
		/<embed[^>]+src\s*=\s*["']([^"']+)["']/i,
		/<iframe[^>]+src\s*=\s*["']([^"']+\.pdf[^"']*)["']/i,
		/location\.href\s*=\s*['"]([^'"]+\.pdf[^'"]*)['"]/i,
		/["'](https?:\/\/[^"']+\.pdf[^"']*)["']/i,
	];
	for (const pattern of patterns) {
		const match = pattern.exec(html);
		if (!match) continue;
		const cleaned = match[1].replace(/\\\//g, '/').replace(/&amp;/g, '&').replace(/#.*$/, '').trim();
		if (!cleaned || cleaned.startsWith('data:')) continue;
		try {
			const resolved = new URL(cleaned, pageUrl);
			return assertSafeDerivedUrl(resolved, new URL(pageUrl).host);
		} catch {
			// try the next pattern
		}
	}
	return null;
}

export function isChallenge(html) {
	// The last five phrases are generic Cloudflare / DDoS-Guard interstitial
	// wording. Without them a LibGen "Just a moment..." page is misreported as
	// "no result rows" (not_found) instead of "we were challenged".
	return /challenges\.cloudflare\.com\/turnstile|are you (a )?robot|ddos-guard|checking your browser|verification - sci-hub|just a moment|attention required|cf-browser-verification|cf_chl_|enable javascript (and )?cookies|verify you are human|please wait while we (verify|check)/i.test(
		html
	);
}

/** "Sci-Hub | <title> | <doi>" → "<title>". */
export function pageTitle(html) {
	const match = /<title>([^<]*)<\/title>/i.exec(html);
	if (!match) return undefined;
	const title = match[1].replace(/\s+/g, ' ').trim();
	const parts = title.split('|').map((s) => s.trim());
	if (parts.length >= 2) {
		const inner = parts.slice(1, parts.length > 2 ? -1 : undefined).join(' | ').trim();
		if (inner && !/^10\.\d{4,9}\//.test(inner)) return inner;
		return undefined;
	}
	return title || undefined;
}
