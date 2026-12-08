# dsh-scihub v0.6.2 Robustness Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the 6 cross-platform/robustness defects found in the 2026-12-08 audit (2 security, 1 version-contract, 3 availability), with offline regression tests, and ship v0.6.2.

**Architecture:** All fixes are surgical edits inside existing `lib/*.mjs` modules plus additive offline test files. No new module, no dependency, no change to the 18 tool names/signatures, the attribution block, or the GET backward-compatibility path. Security fixes live in the shared HTTP layer (`lib/http.mjs`) and are exercised by a new `test-http-security.mjs`.

**Tech Stack:** Node ESM `.mjs`, `node:` builtins only, `node:test`-style plain `assert` scripts run via `node test-*.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-08-robustness-audit.md` — the authority for every exact value below.

## Global Constraints

- Version target `0.6.2`; `engines.node` stays `">=22"` (do NOT raise it — U1 is fixed with a fallback, not a version bump).
- Zero third-party dependencies; only `node:` imports. No `@deepseek-ai/*` imports.
- 18 tools: names, parameter schemas, and the GET-path byte-compatibility of `httpGet` must not change.
- README `## 致谢与法律声明` block (heartleo/zlib + MIT + UNOFFICIAL + 版权归属 + 免责声明) and the Open Library / Google Books attribution line are verbatim-frozen. Preserve byte-for-byte.
- Every fix is TDD: write the failing test, watch it fail for the missing behavior, write minimal code, watch it pass, commit.
- Every task keeps the full offline suite green on Node v24; `test-smoke.mjs` (live-network) is excluded from gates (known unrelated pre-existing failure at :155).
- Do not modify `lib/naming.mjs` — its robustness was verified, not found defective.

## Review Focus

These are the inputs/conditions most likely to bite a user that the pre-existing tests never exercised. Each is pinned to a test in the owning task:

1. A 302 with `Cookie`/`Authorization`/custom secret headers on an EAPI-style POST → must not forward credentials to the redirect target, and method/body must not replay (Task 1, `test-http-security.mjs`).
2. A redirect/derived URL using an IPv4-mapped IPv6 literal in hex form (`[::ffff:7f00:1]`) → must be refused as private (Task 2, `test-http-security.mjs`).
3. A Node 22.0/22.1 runtime lacking `zlib.crc32` → plugin must still load and EPUB writes must still produce correct CRCs (Task 3, `test-ebookmeta.mjs` fallback unit test).
4. A comma-separated `ZLIB_DOMAIN` → `getSession`/`eapiRequest` must pick one valid origin, not produce `https://a.example,https` (Task 4, `test-zlib.mjs`).
5. A filesystem that rejects hard links (`EPERM`/`ENOTSUP`) → downloads must still land via `copyFile` fallback (Task 5, injected-fs test).
6. A metadata target file held open on Windows (`EPERM` on rename) → `atomicReplace` must retry with a bound, then fail cleanly without leaving temp files (Task 6, injected-rename test).

---

### Task 1: Redirect credential stripping (S1)

**Files:**
- Modify: `lib/http.mjs:221-235` (`onResponse` redirect branch)
- Modify: `lib/zlib-api.mjs:195-207` (post-response check in `eapiRequest`)
- Create: `test-http-security.mjs`

**Interfaces:**
- Consumes: `httpGet(url, options, redirectsLeft)` — `options` may carry `method`, `headers`, `body`, `referer`, `accept`, `timeoutMs`, `signal`, `proxy`. `eapiRequest` passes remix credential headers in `options.headers`.
- Produces: exported pure `sanitizeRedirectOptions(options, { sameHost, status }) -> options'` — for 301/302/303 forces `method:'GET'` and `body:undefined`; when `!sameHost` strips credential headers (`cookie`, `authorization`, `proxy-authorization`, `remix-userid`, `remix-userkey`, any `/^x-/i`); for 307/308 keeps method/body but still strips credentials on cross-host. Exported pure `isForeignRedirect(responseUrl, targetUrl) -> boolean` (host comparison, case-insensitive). `httpGet` still resolves `{status, headers, body, url}`; `eapiRequest` rejects with `STATUS_DOMAIN_UNREACHABLE` when `isForeignRedirect(response.url, target.href)`.

- [ ] **Step 1: Write failing tests in `test-http-security.mjs`**

Import `httpGet` and the pure helper `sanitizeRedirectOptions` from `./lib/http.mjs` via `pathToFileURL(resolve(...))` (Windows ESM absolute-path rule).

Test A (pure, no network): `sanitizeRedirectOptions({ method:'POST', headers:{'x-secret':'SUPERSECRET', cookie:'remix_userkey=LEAKME', authorization:'Bearer X', 'remix-userid':'42', 'remix-userkey':'k', 'user-agent':'ua', accept:'*/*'}, body:'hello=world' }, { sameHost:false, status:302 })` → result has no `x-secret`/`cookie`/`authorization`/`remix-userid`/`remix-userkey`, keeps `user-agent`/`accept`, `method === 'GET'`, `body === undefined`. Test A2: same call with `{ sameHost:true, status:302 }` → credentials headers are PRESERVED (same host is legitimate), but `method === 'GET'` and `body === undefined` still. Test A3: `{ sameHost:false, status:307 }` → credentials stripped but `method === 'POST'` and `body` preserved (307/308 keep method).

Test B (integration, `node:http` fake server on `127.0.0.1`): `/start` returns `302` to `/leak` on the SAME host+port; caller sends POST + `x-secret` + `cookie` + body. Assert `/leak` received `method === 'GET'`, `x-secret` still present (same host — not stripped), body empty, final status 200. This proves 302 method/body downgrade end-to-end without colliding with `assertSafeDerivedUrl`'s private-host guard (a cross-host redirect between two loopback addresses would be rejected before reaching the strip logic).

Test C: `eapiRequest` against a fake EAPI that returns a same-host `302` to `/other` with a JSON error body → rejects with `STATUS_DOMAIN_UNREACHABLE` (cross-host rule exercised via the exported host-comparison helper `isForeignRedirect(responseUrl, targetUrl)` if needed; keep it pure). Guard the suite behind an import-direct guard.

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-http-security.mjs`
Expected: FAIL — `/leak` still sees `x-secret`/`cookie` and method `POST` (the exact leak reproduced in the audit).

- [ ] **Step 3: Implement redirect sanitization in `lib/http.mjs`**

In the redirect branch: compute `sameHost = next.host.toLowerCase() === parsed.host.toLowerCase()`. Build the forwarded options from `options`, and when the status is 301/302/303 force `method:'GET'` and `body:undefined`; when `!sameHost`, strip credential headers (`cookie`, `authorization`, `proxy-authorization`, `remix-userid`, `remix-userkey`, and every key matching `/^x-/i`) from `options.headers`. Pass the sanitized options to the recursive `httpGet(next, sanitized, redirectsLeft - 1)`. Keep non-credential headers (UA/accept/accept-language/referer) intact.

- [ ] **Step 4: Implement EAPI cross-host refusal in `lib/zlib-api.mjs`**

After `httpGet` resolves and before parsing the envelope: if `response.url` parses to a host different from `target.host`, throw a `ZlibError` with `STATUS_DOMAIN_UNREACHABLE` and a Chinese message (e.g. `Z-Library 响应跳转到其它域名，已拒绝请求。`). Do not include the URL's query/credentials in the message.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node test-http-security.mjs && node test-http-methods.mjs && node test-zlib.mjs`
Expected: all PASS; legacy GET tests still green.

- [ ] **Step 6: Commit**

```bash
git add lib/http.mjs lib/zlib-api.mjs test-http-security.mjs
git commit -m "fix(security): strip credentials on cross-host redirects"
```

---

### Task 2: IPv4-mapped IPv6 SSRF closure (S2)

**Files:**
- Modify: `lib/http.mjs:10` (import `node:net`), `:37-58` (`isPrivateHost`)
- Modify: `test-http-security.mjs` (append tests)

**Interfaces:**
- Consumes: nothing new. `isPrivateHost(hostname)` is exported; `assertSafeDerivedUrl(candidate, sourceHost)` calls it.
- Produces: `isPrivateHost` now returns true for hex-form mapped loopback/private; signature unchanged.

- [ ] **Step 1: Write failing tests (append to `test-http-security.mjs`)**

Assert `isPrivateHost('[::ffff:7f00:1]') === true`, `isPrivateHost('[::ffff:a00:1]') === true`, `isPrivateHost('::ffff:127.0.0.1') === true` (regression — must stay true), and `assertSafeDerivedUrl('http://[::ffff:7f00:1]/x.pdf','public.example.com')` throws. Also assert a genuinely public IPv6 literal (e.g. `[2606:4700::1111]`) stays false.

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-http-security.mjs`
Expected: FAIL on the hex-form assertions (currently `false`).

- [ ] **Step 3: Implement numeric IP classification in `lib/http.mjs`**

Add `import net from 'node:net'`. Extract an `isPrivateIPv4(a,b,c,d)` numeric helper capturing the existing octet rules (0/10/127/≥224, 169.254, 172.16-31, 192.168/192.0, 100.64-127, 198.18/19/51, 203.0). Keep `isPrivateHost` string handling for localhost/local/internal and the existing public IPv6 prefixes. For any `h` starting with `::ffff:`, parse the remainder: if it contains `.`, split into 4 decimal octets; else split on `:` into up to 8 hex groups and take the last 4 as bytes; feed both into `isPrivateIPv4`. Handle bracketed input as today.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test-http-security.mjs && node test-proxy.mjs && node test-http-methods.mjs`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/http.mjs test-http-security.mjs
git commit -m "fix(security): close IPv4-mapped IPv6 SSRF bypass"
```

---

### Task 3: crc32 fallback for Node 22.0/22.1 (U1)

**Files:**
- Modify: `lib/ebookmeta.mjs:13` (import + crc32 selection), add fallback helper near it
- Modify: `test-ebookmeta.mjs` (append fallback unit test)

**Interfaces:**
- Consumes: `deflateRawSync`, `inflateRawSync` from `node:zlib` (unchanged).
- Produces: exported `computeCrc32(data: Buffer) -> number` — the selected implementation (native when available, fallback otherwise); existing EPUB write path (`entry.crc = computeCrc32(entry.data)` at former :476) uses it. `readMeta`/`writeMeta`/`renameByMeta` signatures unchanged.

- [ ] **Step 1: Write failing test (append to `test-ebookmeta.mjs`)**

Import `computeCrc32`. Assert it returns the known CRC32 of `Buffer.from('123456789')` === `0xCBF43926`, and that of an empty buffer === `0`. Export a `fallbackCrc32` too and assert the same two vectors from the fallback directly, so the fallback branch itself is pinned even on Node v24 where native exists.

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-ebookmeta.mjs`
Expected: FAIL — `computeCrc32` is not exported.

- [ ] **Step 3: Implement namespace import + fallback in `lib/ebookmeta.mjs`**

Replace the named `crc32` import with `import * as zlib from 'node:zlib'`; keep `const { deflateRawSync, inflateRawSync } = zlib`. Implement `fallbackCrc32(buf)` with a lazily-built 256-entry CRC table (polynomial `0xEDB88320`) and export it. Define `export const computeCrc32 = typeof zlib.crc32 === 'function' ? zlib.crc32 : fallbackCrc32;`. Change the write path to use `computeCrc32`. Do not touch `engines`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test-ebookmeta.mjs && node test-zlib-meta.mjs`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/ebookmeta.mjs test-ebookmeta.mjs
git commit -m "fix(meta): CRC32 fallback for Node 22.0/22.1"
```

---

### Task 4: Comma-separated ZLIB_DOMAIN (U2)

**Files:**
- Modify: `lib/zlib-api.mjs:61-70` (add helper), `:131-156` (`getSession`), `:165-168` (`eapiRequest` fallback)
- Modify: `test-zlib.mjs` (append test near existing env tests)

**Interfaces:**
- Consumes: `normalizeDomain(value)` (existing, unchanged).
- Produces: `firstValidDomain(value)` exported — splits on `,`, returns the first `normalizeDomain` result that is non-empty, else `''`. Used by `getSession` and `eapiRequest` in place of direct `normalizeDomain(env.ZLIB_DOMAIN)`.

- [ ] **Step 1: Write failing test (append to `test-zlib.mjs`)**

Assert `firstValidDomain('https://a.example,https://b.example') === 'https://a.example'`, `firstValidDomain('bad,,https://b.example') === 'https://b.example'`, `firstValidDomain('') === ''`. Then set `ZLIB_DOMAIN='https://a.example,https://b.example'` with a fake EAPI bound on `a.example`'s resolved address (or assert the request target host via the existing fake-server harness) and assert `getSession()` reports `domain === 'https://a.example'` (not `https://a.example,https`).

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-zlib.mjs`
Expected: FAIL — current `normalizeDomain` returns `https://a.example,https`.

- [ ] **Step 3: Implement `firstValidDomain` and wire it in `lib/zlib-api.mjs`**

Export `firstValidDomain`. Replace `normalizeDomain(env.ZLIB_DOMAIN)` in `getSession` (`:135`) and in `eapiRequest`'s domain fallback (`:167`) with `firstValidDomain(env.ZLIB_DOMAIN)`. Leave `zlibCheckDomains`' comma-splitting logic untouched.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test-zlib.mjs`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/zlib-api.mjs test-zlib.mjs
git commit -m "fix(zlib): pick first domain from comma-separated ZLIB_DOMAIN"
```

---

### Task 5: Hard-link fallback for unsupported filesystems (U3)

**Files:**
- Modify: `lib/host.mjs:44` (import `copyFile`, `constants`), `:1301-1334` (`writeUniqueFile`)
- Modify: `test-integration.mjs` (append injected-fs test)

**Interfaces:**
- Consumes: `writeUniqueFile(dir, fileName, body)` (internal), `sameBytes(path, body)` (internal).
- Produces: exported `publishTemp(tmp, target, { linkImpl = link, copyImpl = copyFile } = {}) -> Promise<void>` — atomically creates `target` from `tmp`; on `linkImpl` error codes `EPERM|ENOTSUP|EXDEV|EMLINK` retries via `copyImpl(tmp, target, COPYFILE_EXCL)`; propagates `EEXIST` unchanged (so `writeUniqueFile` keeps its reuse/suffix logic). `writeUniqueFile` calls `publishTemp(tmp, path)` in place of `link(tmp, path)`.

- [ ] **Step 1: Write failing test (append to `test-integration.mjs`)**

Import `publishTemp`. Use a real temp dir. Test A: inject `linkImpl` that throws `{code:'EPERM'}` and `copyImpl` = real `copyFile`; assert target exists with the temp's bytes. Test B: inject `linkImpl` throwing `{code:'EEXIST'}` and a `copyImpl` spy; assert `publishTemp` rejects with `code==='EEXIST'` and the spy was not called. Test C: default path (real `link`) still works.

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-integration.mjs`
Expected: FAIL — `publishTemp` not exported.

- [ ] **Step 3: Implement `publishTemp` and wire it into `lib/host.mjs`**

Add `copyFile` and `constants` to the `node:fs/promises` / `node:fs` imports. Implement `publishTemp` per its interface. In `writeUniqueFile`, replace `await link(tmp, path)` with `await publishTemp(tmp, path)`; leave the surrounding `catch (error) { if (error.code !== 'EEXIST') throw error; ...sameBytes... }` unchanged.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test-integration.mjs && node test-optimizations.mjs && node test-zlib.mjs`
Expected: all PASS; dedupe/`(2)` suffix behavior unchanged.

- [ ] **Step 5: Commit**

```bash
git add lib/host.mjs test-integration.mjs
git commit -m "fix(host): copyFile fallback when hard links are unsupported"
```

---

### Task 6: Bounded rename retry on Windows file lock (U4)

**Files:**
- Modify: `lib/ebookmeta.mjs:360-370` (`atomicReplace`)
- Modify: `test-ebookmeta.mjs` (append injected-rename test)

**Interfaces:**
- Consumes: `writeFile(tmp, bytes, {flag:'wx'})`, `unlink`, `join/dirname/basename`.
- Produces: exported `atomicReplace(path, bytes, { renameImpl = rename, retries = 3, delayMs = 25 } = {}) -> Promise<void>` — on `EPERM`/`EBUSY` from `renameImpl`, retry up to `retries` times with `delayMs * 2^i` backoff; on exhaustion rethrow; always unlink the temp on failure; on success leave no temp. Existing callers use defaults.

- [ ] **Step 1: Write failing test (append to `test-ebookmeta.mjs`)**

Import `atomicReplace`. Test A: `renameImpl` throws `{code:'EPERM'}` twice then succeeds on the 3rd call — assert resolve, target has the new bytes, temp removed, call count === 3. Test B: `renameImpl` always throws `EPERM` with `retries:2, delayMs:1` — assert rejects with `EPERM`, no temp left, original target bytes untouched. Test C: a non-retryable error (`EACCES`) is thrown immediately (call count === 1).

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-ebookmeta.mjs`
Expected: FAIL — `atomicReplace` not exported (or ignores injected options).

- [ ] **Step 3: Implement bounded retry in `lib/ebookmeta.mjs`**

Change `atomicReplace` to accept the third options object with the default `renameImpl = rename`. Wrap only the `renameImpl(tmp, path)` call in a retry loop over `EPERM`/`EBUSY` with bounded exponential backoff. Keep `writeFile(tmp,...,'wx')` and the finally-unlink-on-error behavior. Update the two internal callers (former `:541`, `:629`) — they keep defaults.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node test-ebookmeta.mjs && node test-zlib-meta.mjs`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add lib/ebookmeta.mjs test-ebookmeta.mjs
git commit -m "fix(meta): bounded rename retry on locked Windows targets"
```

---

### Task 7: Version 0.6.2 + docs + release verification

**Files:**
- Modify: `package.json` (version `0.6.1` → `0.6.2`; add any new test files to `files`); `test-zlib.mjs:1066` and `test-zlib-meta-tools.mjs:155` version pins; `README.md` (version strings + runtime note "Node.js ≥ 22"; add the new test to the self-test list); `locale/en.json`, `locale/zh.json` (version/count strings if present)

**Interfaces:**
- Consumes: all prior tasks' committed state.
- Produces: publishable `0.6.2` tarball.

- [ ] **Step 1: Write failing doc assertions (append to `test-zlib-meta-tools.mjs`)**

Assert `package.json.version === '0.6.2'`, README contains `0.6.2` and a `Node.js ≥ 22` runtime note, and `test-http-security.mjs` appears in `package.json.files`. Keep the attribution assertions verbatim (do not loosen them).

- [ ] **Step 2: Run test to verify it fails**

Run: `node test-zlib-meta-tools.mjs`
Expected: FAIL on version `0.6.2`.

- [ ] **Step 3: Update version/docs**

Bump version only in current-version spots (distribution table, tarball URL, install example, package.json, both version-pin assertions); leave historical `0.5.3`/`0.6.0`/`0.6.1` labels intact. Add `test-http-security.mjs` to `files`. Add the Node runtime note and `node test-http-security.mjs` to the README self-test list. Preserve the attribution block byte-for-byte.

- [ ] **Step 4: Run full verification**

Run: `node --check` on every `.mjs`; then all offline suites:
`test-naming test-integration test-libgen test-proxy test-optimizations test-refresh test-http-methods test-http-security test-zlib test-ebookmeta test-metasource test-zlib-meta test-zlib-meta-tools`
Expected: all PASS. Then `npm pack --dry-run` → `dsh-scihub@0.6.2`, includes `test-http-security.mjs`, `lib/*`, all locale files.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "docs(0.6.2): robustness fixes + version/docs update"
```

## Execution note

Local publish/tag/Release are performed by the controller AFTER this plan's final review, per the established release chain (commit → `npm publish` → tag via `gh api` → GitHub Release → marketplace PR). Those side effects are outside the worktree and are not subagent tasks.
