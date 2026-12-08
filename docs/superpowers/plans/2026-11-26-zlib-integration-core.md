# Z-Library 原生整合 v0.6.0 — 实现计划

> 由 writing-plans 生成。设计来源：`docs/superpowers/specs/2026-11-26-zlib-integration-design.md`（revision 1c71c5c0，用户已批准「先做 v0.6.0 核心工具」）。
> 批准前不动产品代码；本计划落盘后再选择执行方式（subagent-driven / native）。

## Goal

在不安装任何外部二进制、不引入第三方 npm 依赖的前提下，把 `heartleo/zlib`（MIT，Z-Library 的 Go 客户端）的 EAPI 协议能力原生重写进 dsh-scihub，新增 9 个 `zlib_*` 工具，与既有 5 个工具并列，形成「Sci-Hub / LibGen / Z-Library」三来源统一插件。

v0.6.0 交付的核心能力：登录态、关键词搜索、书籍详情、按 book id/hash 下载、配额、收藏、下载历史、镜像诊断、删历史。元数据写入（v0.6.1）与 Kindle/WeRead（v0.7.0）**不在本计划范围**。

## Architecture

- **纯协议层** `lib/zlib-api.mjs`：只做 EAPI HTTP 与 JSON 信封解析，不碰文件系统、不引用 host，避免与 host.mjs 循环依赖。导出 `getSession / eapiRequest / zlibSearch / zlibGetBook / zlibDownload / zlibProfile / zlibSaved / zlibHistory / zlibDeleteHistory / zlibCheckDomains`。
- **工具接线层** `lib/host.mjs`：新增 `registerZlibTools(ctx, pluginConfig)`（与 `registerLibgenTools` / `registerRefreshTool` 同构），负责参数校验、schema、render、以及把下载字节交给 host 里的原子写。文件名复用 `buildFileNameStem`，落盘复用 `writeUniqueFile`（目录 `zlib/`）。
- **HTTP 底座** `lib/http.mjs`：对 `httpGet` 做向后兼容的最小扩展（新增 `method` / `headers` / `body` 选项），使它能发 EAPI 的 form POST 并拿到响应头；现有所有 GET 调用零改动。

数据流：`zlib_search(query)` → EAPI `POST /eapi/book/search` → 命中列表（含 id/hash/title/author/year/ext）→ 用户挑一条 → `zlib_download(id, hash)` → EAPI `GET /eapi/book/{id}/{hash}/file` 拿 CDN 链接 → 向 CDN 请求（**剥掉所有 remix 凭据头/cookie，带 Referer**）→ `buildFileNameStem` 命名 + `writeUniqueFile` 原子写 → 返回路径。

## Tech Stack

- Node 内置：`node:http` / `node:https` / `node:fs` / `node:path` / `node:url` / `node:assert` / `node:test` 风格（现有测试是裸 assert 脚本，沿用，不引入 test runner 依赖）。
- 零第三方 npm 依赖；`engines.node >= 22` 不变。
- 凭据只从 `process.env` 读：`ZLIB_EMAIL` + `ZLIB_PASSWORD`（优先）或 `ZLIB_COOKIE`（仅内联 `remix_userid=...; remix_userkey=...`）；域名只从 `ZLIB_DOMAIN`（缺省用内置候选表）。

## Spec

设计文档 `docs/superpowers/specs/2026-11-26-zlib-integration-design.md`，关键约束逐条复述：
1. 九工具名固定：`zlib_status / zlib_search / zlib_get_book / zlib_download / zlib_profile / zlib_saved / zlib_history / zlib_check_domains / zlib_delete_history`。
2. 新 STATUS 常量：`not_configured / session_expired / domain_unreachable / quota_exhausted`，**不折叠成 error+message**。
3. 凭据绝不进工具参数、输出、日志、README 示例；schema 中不得出现 email/password/cookie 字段。
4. 下载 CDN 链接时必须剥掉 `remix-userid` / `remix-userkey` 的 header 与 cookie（官方 download.go:258-259）；带 Referer。
5. 会话失效 = HTTP 400 + `{"success":0,"error":"Invalid credentials"|"Please login"}`，分类为 `session_expired`，并清空内存会话以便下次重登一次。
6. 所有 EAPI 请求必须带 `source: android` header 以及 remix 头与同名 cookie，否则 Access denied。
7. 内存态惰性登录，不落盘 cookie，不做定时刷新；email/password 与 cookie 都设时 email/password 优先。
8. README 新增 Z-Library 章节，明确致谢 `heartleo/zlib`（MIT，https://github.com/heartleo/zlib）+ 非官方声明 + 版权归属 + 免责声明。

## Global Constraints

- **不写产品代码直到本计划被批准执行**（已批准 v0.6.0，本计划即为执行依据）。
- 每个任务按 TDD 五步：写失败测试 → 跑确认失败 → 实现 → 跑确认通过 → commit。测试一律离线（本地 `http.createServer` 假 EAPI server），不连真实 Z-Library。
- 向后兼容红线：任何对 `httpGet` / `Config` / `STATUS_LABELS` 的改动都不得让现有 7 套离线测试（test-smoke / naming / integration / libgen / proxy / optimizations / refresh）失败；每任务结束跑全量。
- `application:"applied"` 的热挂载经验不用于本计划发版判断——按既有流程 npm publish + tag + Release + 本机 remove/install + 目录 tarball PR。
- 凭据、cookie、token 不得出现在任何测试夹具的断言输出里（用假值并只断言「未泄漏」）。
- 源码固定 `E:\DshConfig\dsh-scihub`；`_` 前缀临时文件会被宿主清理，中间产物放 `dsh-*` 目录。

## Review Focus

按优先级，reviewer 应重点核对：
1. **凭据卫生**：参数 schema 无凭据字段；CDN 请求确实剥掉 remix 头与 cookie；日志/render 不含凭据。
2. **失败分类**：`session_expired` / `not_configured` / `domain_unreachable` / `quota_exhausted` 能被测试稳定触发且互不串味；`session_expired` 后会话被清空。
3. **向后兼容**：`httpGet` 扩展后所有既有测试全绿；`Config.validate({})` 默认值不变。
4. **零依赖**：`package.json` 无新 dependency；无 `child_process`；不调用官方二进制。
5. **原子写与命名**：复用 `writeUniqueFile`，不覆盖同名、字节相同复用、不同加 `(2)`；文件名走 `buildFileNameStem` 且保持 230 字节上限。
6. **致谢合规**：README 有 heartleo/zlib 致谢 + MIT + 非官方 + 版权 + 免责五要素。

---

## Task 1 — 扩展 httpGet 支持 method/headers/body（向后兼容）

**Files**：`lib/http.mjs`，`test-http-methods.mjs`（新建）

**Interfaces**
- Consumes：`httpGet(url, options={}, redirectsLeft=5)` 现状（:173），返回 `{status, headers, body:Buffer, url}`。
- Produces：`httpGet` 新增识别 `options.method`（默认 GET）、`options.headers`（对象，合并进默认 UA/accept）、`options.body`（Buffer|string）；非 GET 走 `client.request(parsed, opts, cb)`，写 body；响应头原样返回。GET 路径行为字节级不变。

**TDD**
1. 写测试：`test-http-methods.mjs` 起本地 server，`POST /echo` 回显 method、指定 header、body；断言 `httpGet(url,{method:'POST',headers:{'x-t':'v'},body:'a=1'})` 能拿到 `{status:200,...}` 且回显正确；再断言老式 `httpGet(url)` 仍返回 200 且带 UA。
2. 跑 `node test-http-methods.mjs` → 失败（POST 未被支持，实际发成 GET）。
3. 实现：在 `httpGet` 内按 method 分派 `client.get` / `client.request`，合并 headers，写 body；保留重定向与 `assertSafeDerivedUrl` 逻辑。
4. 跑 `node test-http-methods.mjs` → 通过；再跑全量 7 套 → 全绿。
5. commit：`test(http): cover POST/headers/body in httpGet (backward compatible)`。

## Task 2 — zlib-api 骨架：会话、信封、status

**Files**：`lib/zlib-api.mjs`（新建），`test-zlib.mjs`（新建，先写骨架用例）

**Interfaces**
- Consumes：`httpGet` 新能力；`process.env` 的 `ZLIB_EMAIL/ZLIB_PASSWORD/ZLIB_COOKIE/ZLIB_DOMAIN`。
- Produces：模块级 `getSession(env=process.env)`（惰性登录：email/password 优先→`POST /eapi/user/login` form→`user.id` + `remix_userkey`；否则解析 `ZLIB_COOKIE` 内联串；失败抛带分类的错误）；`eapiRequest(method, path, {form,query,auth})`（拼 domain、注入 `source: android` + remix 头与同名 cookie、解析 `{"success":0|1,"error"}` 信封，非 2xx 也解析信封并保留原文）；`zlibStatus()` 返回 `{ok, status, domain, loggedIn, quota, message}`。

**TDD**
1. 写测试：假 EAPI server 实现 `/eapi/user/login`（校验 email/password，返回 user.id + remix_userkey）、`/eapi/user/profile`（校验 remix 头与 cookie、source:android，缺一返回 Access denied）、会话失效路径（HTTP 400 `Invalid credentials`）；用 `temporaryEnv` 注入 env 并断言 `zlibStatus()` 各分支；断言测试输出不含凭据字串。
2. 跑 `node test-zlib.mjs` → 失败（模块不存在）。
3. 实现 `lib/zlib-api.mjs` 骨架三函数 + 四个新 STATUS 常量导出。
4. 跑 `node test-zlib.mjs` → 通过；跑全量 → 全绿。
5. commit：`feat(zlib): EAPI session + envelope + status (v0.6.0 part 1)`。

## Task 3 — 读类工具 API：search / get_book / profile / saved / history / check_domains / delete_history

**Files**：`lib/zlib-api.mjs`，`test-zlib.mjs`

**Interfaces**
- Consumes：`eapiRequest` / `getSession`。
- Produces：`zlibSearch({query,page,limit,yearFrom,yearTo,languages,extensions,order})`→`POST /eapi/book/search`；`zlibGetBook({id,hash})`→`GET /eapi/book/{id}/{hash}`；`zlibProfile()`→`GET /eapi/user/profile`；`zlibSaved({page})`→`GET /eapi/user/book/saved?page=`；`zlibHistory({page})`→`GET /eapi/user/book/downloaded?page=`；`zlibDeleteHistory({id})`→`GET /eapi/user/book/{id}/delete`；`zlibCheckDomains()`→遍历内置候选域名（可被 `ZLIB_DOMAIN` 覆盖）做轻量探测，返回每个域名的可达性与是否有验证墙（`isChallenge`）。统一返回 `{ok,status,data,message}`。

**TDD**
1. 写测试：假 server 实现上述端点，断言每个函数的入参映射（form/query/路径）与返回结构；断言 `check_domains` 对 challenge 页标记；delete_history 后 server 状态变更。
2. 跑 `node test-zlib.mjs` → 失败（函数未实现）。
3. 实现七个函数。
4. 跑 `node test-zlib.mjs` → 通过；跑全量 → 全绿。
5. commit：`feat(zlib): search/detail/profile/saved/history/domains/delete-history API`。

## Task 4 — zlib_download API：解析文件链接、剥凭据、命名与原子写

**Files**：`lib/zlib-api.mjs`，`lib/host.mjs`（仅加 `saveZlibFile` 复用 `writeUniqueFile`），`test-zlib.mjs`

**Interfaces**
- Consumes：`eapiRequest`、`httpGet`、`buildFileNameStem`、`writeUniqueFile`、`truncationReason`、`isPdf`。
- Produces：`zlibDownload({id,hash})` → `GET /eapi/book/{id}/{hash}/file` 拿 CDN URL → 对 CDN 发 GET，**显式删除 remix-userid/remix-userkey 的 header 与 cookie、带 Referer=books 页** → 校验 `%PDF-`/其它格式魔数与截断 → 返回 `{ok,status,body,headers,fileNameHint,message}`（不写盘）；host 侧 `saveZlibFile(outDir,fileName,body)` 走 `zlib/` 目录 + `writeUniqueFile`。

> 规避循环依赖：zlib-api 不 import host；字节落盘完全由 host 的 registerZlibTools 完成。

**TDD**
1. 写测试：假 server 的 `/file` 返回 CDN 链接，CDN 端点记录收到的 header/cookie/referer；断言下载请求**不含** remix 凭据头/cookie、Referer 正确；断言命名走 `buildFileNameStem`（默认模板）与扩展名保真、重跑幂等、不同字节加 `(2)`；断言截断响应被拒。
2. 跑 `node test-zlib.mjs` → 失败。
3. 实现 `zlibDownload` + `saveZlibFile`。
4. 跑 `node test-zlib.mjs` → 通过；跑全量 → 全绿。
5. commit：`feat(zlib): credential-stripped download + atomic named write`。

## Task 5 — 九个工具接线：schema、render、STATUS_LABELS、零凭据参数

**Files**：`lib/host.mjs`，`test-zlib.mjs`

**Interfaces**
- Consumes：Task 2–4 的 zlib-api 函数；host 现有 `apply` / mock ctx 蓝本（`test-integration.mjs:61`）。
- Produces：`registerZlibTools(ctx, pluginConfig)` 在 `apply()` 末尾调用（紧邻 `registerLibgenTools`/`registerRefreshTool`），注册九个工具，每个含 `output.schema`、`render`、`timeoutMs`、`isConcurrencySafe`、`presentCall`；新增九个 ZLIB_*_SCHEMA；`STATUS_LABELS` 增加 `not_configured/session_expired/domain_unreachable/quota_exhausted` 四个中文标签；新增 `renderZlib*` 人话渲染（服务端算好，遵循 USER.md）。

**TDD**
1. 写测试：mock ctx 调 `apply`，断言九个工具名齐、每个 schema 的 properties **不含** email/password/cookie（递归扫）；断言各工具 happy path 与失败分类 render 输出人话且不含凭据；断言 STATUS_LABELS 四新值存在。
2. 跑 `node test-zlib.mjs` → 失败（工具未注册）。
3. 实现 `registerZlibTools` + schemas + renders + labels。
4. 跑 `node test-zlib.mjs` → 通过；跑全量 → 全绿。
5. commit：`feat(zlib): register 9 zlib_* tools with credential-free schemas`。

## Task 6 — 文档、致谢、版本与打包清单

**Files**：`README.md`，`locale/en.json`，`locale/zh.json`，`package.json`，`test-zlib.mjs`（全量收尾）

**Interfaces**
- Consumes：Task 1–5 的实现与测试结果。
- Produces：README 新增「Z-Library（0.6.0 起）」章节（九工具表 + 环境变量说明只写变量名不写值 + 凭据不入会话 + 三步下载流程 + 失败状态表）；**致谢 heartleo/zlib（MIT，链接）+ 非官方 + 版权归属 + 免责**；locale 双语文案补九工具；`package.json` version→`0.6.0`、description 增 Z-Library、keywords 增 `zlib`、`files` 增 `test-zlib.mjs`、`test-http-methods.mjs`。

**TDD**
1. 写/更新测试断言：README 含致谢五要素（grep 五关键词）；locale 双语含 `zlib_status`；package.json files 含两新测试。
2. 跑 `node test-zlib.mjs` → 失败（文档未改）。
3. 改文档/配置。
4. 跑 `node test-zlib.mjs` → 通过；`node --check` 全量；全量测试；`npm pack --dry-run` 确认 0.6.0 且含四新文件。
5. commit：`docs(0.6.0): Z-Library chapter + attribution/disclaimer + packaging`。

## Task 7 — 全量验证与发版（沿用既有发布流程）

**Files**：无源码改动（除必要修正）

**TDD**
1. 复核：8 套离线测试全 ALL PASS；`node --check` 全 OK；`npm pack --dry-run` 版本 0.6.0。
2. commit/push main → npm publish（`sidady`，CDN 延迟用 curl 复核 dist-tags）→ `git tag v0.6.0` push → `npm pack --silent` 生成实体 tgz → `gh release create v0.6.0`。
3. 本机 `plugin_manager remove_bundle dsh-scihub` → `install_bundle target=dsh-scihub@0.6.0`；复核 tools 含九个 `zlib_*`（count=14）、`import('dsh-scihub')` OK、包内 `node test-zlib.mjs` ALL PASS。
4. 另开小 PR 把目录 `data/plugins/stallenlu__dsh-scihub.yml` 的 `tarball:` v0.5.3→v0.6.0（fork 分支 + 上游 PR，参考 #17379）。
5. 全链路交付 dsh-ui：三来源工具清单 + 致谢 + 凭据说明 + 唯一待合并目录 PR。

---

## Self-Review（写完计划后执行，结果写入 dv）

- **规格覆盖**：九个工具、EAPI 全端点、凭据卫生、四新 STATUS、剥凭据下载、致谢五要素 —— 逐条映射到 Task 2/3/4/5/6，无遗漏。
- **步骤单一性**：Task 1 只动 httpGet；Task 2–4 只动 zlib-api（+Task 4 一处 host 写盘 helper）；Task 5 只接线；Task 6 只文档/配置；Task 7 只发版。无跨任务混杂。
- **类型一致**：zlib-api 各函数统一 `{ok,status,data|body,message}`；host 工具统一既有 `{ok,status,...}` + render；STATUS 常量命名与设计文档一致。
- **Review Focus 覆盖**：6 条 review focus 均有对应 Task 的 TDD 断言（凭据→T2/T4/T5，分类→T2/T5，兼容→T1/T7，零依赖→T6，原子写→T4，致谢→T6）。
- **比例**：7 个 Task，代码任务 4 个、文档/发版 3 个，无「一个任务塞十件事」；每个 Task 的 TDD 五步齐全。

## 执行方式选择（计划批准后由用户选）

- **subagent-driven-development**：每个 Task 派独立子代理实现 + 独立 reviewer，适合本计划（Task 隔离清晰、测试可独立跑）。
- **executing-plans / native**：在当前会话内逐个 Task 自己实现，适合想要全程可见、少切换的场景。
