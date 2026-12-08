/**
 * Offline security regression for redirect credential stripping (S1).
 * Run directly: node test-http-security.mjs
 * Importing this file must NOT run assertions (import-direct guard below).
 *
 * Windows ESM: use pathToFileURL(resolve('lib/http.mjs')).href — a bare
 * D:/... absolute path does not load as an ESM specifier on Windows.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const httpUrl = pathToFileURL(resolve('lib/http.mjs')).href;
const zlibUrl = pathToFileURL(resolve('lib/zlib-api.mjs')).href;
const { sanitizeRedirectOptions, isForeignRedirect, httpGet, isPrivateHost, assertSafeDerivedUrl } = await import(httpUrl);
const { STATUS_DOMAIN_UNREACHABLE, STATUS_ERROR, ZlibError, eapiRequest } = await import(zlibUrl);

async function run() {
	// Test A: cross-host 302 strips credential headers, keeps benign ones,
	// forces GET and drops the body. Input must not be mutated.
	{
		const original = {
			method: 'POST',
			headers: {
				'x-secret': 'SUPERSECRET',
				cookie: 'remix_userkey=LEAKME',
				authorization: 'Bearer X',
				'proxy-authorization': 'Basic YWJj',
				'remix-userid': '42',
				'remix-userkey': 'k',
				'user-agent': 'ua',
				accept: '*/*',
				'accept-language': 'en-US',
				referer: 'https://example.test/start',
			},
			body: 'hello=world',
		};
		const result = sanitizeRedirectOptions(original, { sameHost: false, status: 302 });
		for (const key of ['x-secret', 'cookie', 'authorization', 'proxy-authorization', 'remix-userid', 'remix-userkey']) {
			assert.equal(result.headers[key], undefined, `A: ${key} must be stripped across hosts`);
		}
		assert.equal(result.headers['user-agent'], 'ua', 'A: user-agent preserved');
		assert.equal(result.headers.accept, '*/*', 'A: accept preserved');
		assert.equal(result.headers['accept-language'], 'en-US', 'A: accept-language preserved');
		assert.equal(result.headers.referer, 'https://example.test/start', 'A: referer preserved');
		assert.equal(result.method, 'GET', 'A: 302 forced to GET');
		assert.equal(result.body, undefined, 'A: 302 dropped body');
		assert.equal(original.method, 'POST', 'A: input options not mutated (method)');
		assert.equal(original.body, 'hello=world', 'A: input options not mutated (body)');
		assert.equal(original.headers.cookie, 'remix_userkey=LEAKME', 'A: input headers not mutated');
	}

	// Test A2: same-host 302 keeps credentials (legitimate), still downgrades to GET.
	{
		const result = sanitizeRedirectOptions(
			{ method: 'POST', headers: { 'x-secret': 's', cookie: 'c', 'remix-userid': '42', 'user-agent': 'ua' }, body: 'a=1' },
			{ sameHost: true, status: 302 }
		);
		assert.equal(result.headers['x-secret'], 's', 'A2: x-secret preserved on same host');
		assert.equal(result.headers.cookie, 'c', 'A2: cookie preserved on same host');
		assert.equal(result.headers['remix-userid'], '42', 'A2: remix-userid preserved on same host');
		assert.equal(result.method, 'GET', 'A2: 302 forced to GET');
		assert.equal(result.body, undefined, 'A2: 302 dropped body');
	}

	// Test A3: cross-host 307 strips credentials but keeps method/body.
	{
		const result = sanitizeRedirectOptions(
			{ method: 'POST', headers: { 'x-secret': 's', cookie: 'c' }, body: 'a=1' },
			{ sameHost: false, status: 307 }
		);
		assert.equal(result.headers['x-secret'], undefined, 'A3: x-secret stripped on 307 cross-host');
		assert.equal(result.headers.cookie, undefined, 'A3: cookie stripped on 307 cross-host');
		assert.equal(result.method, 'POST', 'A3: 307 keeps POST');
		assert.equal(result.body, 'a=1', 'A3: 307 keeps body');
	}

	// Test A4: 308 behaves like 307 (method/body preserved, credentials stripped).
	{
		const result = sanitizeRedirectOptions(
			{ method: 'POST', headers: { 'x-custom': 'v' }, body: 'a=1' },
			{ sameHost: false, status: 308 }
		);
		assert.equal(result.headers['x-custom'], undefined, 'A4: x-* stripped on 308 cross-host');
		assert.equal(result.method, 'POST', 'A4: 308 keeps POST');
		assert.equal(result.body, 'a=1', 'A4: 308 keeps body');
	}

	// Pure host comparison: different hosts true; same host different case false.
	assert.equal(isForeignRedirect('https://Example.COM/a', 'https://mirror.example.test/b'), true, 'different hosts → foreign');
	assert.equal(isForeignRedirect('https://Example.COM/a', 'https://example.com/b'), false, 'case-insensitive same host → not foreign');

	// Test C: runtime eapiRequest foreign-redirect refusal. The fake server
	// listens on 127.0.0.1; the 302 points at this machine's hostname, which
	// resolves locally but is a different URL.host (and is not a private host
	// per isPrivateHost), so the redirect passes assertSafeDerivedUrl and
	// reaches the real eapiRequest guard - fully offline.
	{
		const seen = [];
		const server = http.createServer((req, res) => {
			seen.push(req.url);
			if (req.url === '/start-foreign') {
				// Machine hostname: not private per isPrivateHost(), resolves locally,
				// and URL.host differs from 127.0.0.1 - a genuine foreign redirect.
				res.writeHead(302, { location: `http://${(process.env.COMPUTERNAME || 'localhost').toLowerCase()}:${server.address().port}/landing` });
				res.end();
				return;
			}
			if (req.url === '/start-same') {
				res.writeHead(302, { location: '/landing' });
				res.end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ success: 1 }));
		});
		// Bind all interfaces: if COMPUTERNAME resolves to a LAN IP, the
		// foreign redirect must still reach this same fake server.
		const port = await new Promise((done) => server.listen(0, () => done(server.address().port)));
		const env = { ZLIB_DOMAIN: `http://127.0.0.1:${port}` };
		try {
			await assert.rejects(
				() => eapiRequest('GET', '/start-foreign', { auth: false, env }),
				(error) => {
					assert.equal(error.name, 'ZlibError', 'C: eapiRequest throws a ZlibError');
					assert.equal(error.status, STATUS_DOMAIN_UNREACHABLE, 'C: foreign redirect classified as domain_unreachable');
					assert.equal(error.message, 'Z-Library 响应跳转到其它域名，已拒绝请求。', 'C: exact Chinese refusal message');
					assert.ok(!error.message.includes((process.env.COMPUTERNAME || 'localhost').toLowerCase()), 'C: refusal message leaks no host/URL');
					return true;
				}
			);
			assert.deepEqual(seen, ['/start-foreign', '/landing'], 'C: redirect followed, then eapiRequest refused before parse');
			// Counterpart: a same-host 302 is legitimate and must NOT be refused.
			seen.length = 0;
			const response = await eapiRequest('GET', '/start-same', { auth: false, env });
			assert.equal(response.httpStatus, 200, 'C: same-host 302 resolves normally');
			assert.equal(response.ok, true, 'C: same-host JSON envelope parsed');
			assert.deepEqual(seen, ['/start-same', '/landing'], 'C: same-host redirect followed');
		} finally {
			await new Promise((done) => server.close(done));
		}
	}

	// Pure ZlibError contract: the classified error carries no URL/query.
	{
		const error = new ZlibError('Z-Library 响应跳转到其它域名，已拒绝请求。', STATUS_DOMAIN_UNREACHABLE);
		assert.equal(error.status, STATUS_DOMAIN_UNREACHABLE, 'C: foreign redirect uses STATUS_DOMAIN_UNREACHABLE');
		assert.notEqual(error.status, STATUS_ERROR, 'C: not a generic error');
		assert.ok(!error.message.includes('http'), 'C: message carries no URL/query/credential detail');
	}

	// Test B: integration — same-host 302 must downgrade to GET and drop the body,
	// while retaining same-host custom headers. Loopback is intentional: a
	// cross-host loopback redirect would trip assertSafeDerivedUrl first.
	{
		const seen = [];
		const server = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (chunk) => chunks.push(chunk));
			req.on('end', () => {
				seen.push({
					url: req.url,
					method: req.method,
					xSecret: req.headers['x-secret'] || null,
					cookie: req.headers.cookie || null,
					body: Buffer.concat(chunks).toString('utf8'),
				});
				if (req.url === '/start') {
					res.writeHead(302, { location: '/leak' });
					res.end();
					return;
				}
				res.writeHead(200, { 'content-type': 'text/plain' });
				res.end('OK');
			});
		});
		const port = await new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));
		try {
			const response = await httpGet(`http://127.0.0.1:${port}/start`, {
				method: 'POST',
				headers: { 'x-secret': 'SUPERSECRET', cookie: 'remix_userkey=LEAKME' },
				body: 'hello=world',
			});
			assert.equal(response.status, 200, 'B: final response status 200');
			assert.equal(response.body.toString('utf8'), 'OK', 'B: final body is the /leak response');
			assert.equal(seen.length, 2, 'B: both /start and /leak were hit');
			assert.equal(seen[0].method, 'POST', 'B: /start received the original POST');
			assert.equal(seen[0].body, 'hello=world', 'B: /start received the original body');
			assert.equal(seen[1].method, 'GET', 'B: /leak received GET, not replayed POST');
			assert.equal(seen[1].xSecret, 'SUPERSECRET', 'B: same-host x-secret retained');
			assert.equal(seen[1].cookie, 'remix_userkey=LEAKME', 'B: same-host cookie retained');
			assert.equal(seen[1].body, '', 'B: /leak received no replayed body');
		} finally {
			await new Promise((done) => server.close(done));
		}
	}

	// Test S2: IPv4-mapped IPv6 SSRF bypass. The hex form [::ffff:7f00:1] is
	// 127.0.0.1 and [::ffff:a00:1] is 10.0.0.1; both must be treated private.
	{
		assert.equal(isPrivateHost('[::ffff:7f00:1]'), true, 'S2: hex-mapped loopback is private');
		assert.equal(isPrivateHost('[::ffff:a00:1]'), true, 'S2: hex-mapped private 10.0.0.1 is private');
		assert.equal(isPrivateHost('::ffff:127.0.0.1'), true, 'S2: dotted mapped loopback stays private (regression)');
		assert.equal(isPrivateHost('[2606:4700::1111]'), false, 'S2: genuinely public IPv6 stays public');
		assert.throws(
			() => assertSafeDerivedUrl('http://[::ffff:7f00:1]/x.pdf', 'public.example.com'),
			/local network/,
			'S2: derived URL into hex-mapped loopback is refused'
		);
	}
}

// Import-direct guard: importing this module for its helpers must not execute tests.
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
	await run();
	console.log('test-http-security: ALL PASS');
}
