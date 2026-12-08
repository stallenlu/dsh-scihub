# 设计：把 heartleo/zlib 的 Z-Library 能力原生整合进 dsh-scihub

日期：2026-11-26
状态：待用户批准（批准前不写产品代码）

## 意图与为什么

用户要求「把 https://github.com/heartleo/zlib 的全部功能和 dsh-scihub 的功能完整整合」，并在方案选择中明确选了**原生重写进插件**（不用外部 CLI、不并列安装）。用户选择的凭据方式是**读环境变量**（`ZLIB_EMAIL` / `ZLIB_PASSWORD` 或 `ZLIB_COOKIE`），凭据绝不进会话记录、绝不由 Agent 代输。

目标是把 dsh-scihub 从「Sci-Hub + LibGen 论文下载插件」扩展为「学术文献/电子书一站式获取插件」：同一个 DSH 插件里既有 DOI→PDF（Sci-Hub）、关键词→书（LibGen），又有账号制的 Z-Library 搜索/下载/收藏/历史/配额/元数据。

## 已确认的事实（来自官方源码侦察，不是猜测）

- `heartleo/zlib` 是 Go 写的 Z-Library CLI（MIT，★3966，最新 v0.0.16），**不是压缩库**。自带 TUI、CLI 和 MCP server。
- Z-Library 服务端是 **EAPI，朴素的 HTTP form 协议**（`internal/zlib/eapi.go` 等，核心客户端 20 文件约 3400 行）：
  - 登录 `POST /eapi/user/login`，form `email`、`password`；成功返回 `user.id` 与 `remix_userkey`（兼容旧名 `remix_user_key`）。
  - 后续每个请求带 `remix-userid` / `remix-userkey` 两个 header **以及同名 cookie**；搜索还必须带 `source: android` header，否则 `Access denied`。
  - 搜索 `POST /eapi/book/search`：`message`、`page`、`limit`、`e=1`(精确)、`yearFrom`、`yearTo`、`languages[]`、`extensions[]`、`order`。
  - 详情 `GET /eapi/book/{id}/{hash}`；真实文件链接 `GET /eapi/book/{id}/{hash}/file`。
  - 配额 `GET /eapi/user/profile`；下载历史 `GET /eapi/user/book/downloaded?page=`；收藏 `GET /eapi/user/book/saved?page=`；删历史 `GET /eapi/user/book/{id}/delete`。
  - 下载：先解析文件链接，再向 CDN 请求，**必须剥掉 remix 凭据 header**（官方 `download.go:258-259` 明确这么做，避免把 key 交给第三方 CDN），带 `Referer`。
  - 会话失效统一返回 HTTP 400 + `{"success":0,"error":"Invalid credentials"|"Please login"}`，要分类成「登录态过期」而不是普通错误。
  - 全部端点返回 `{"success":0|1,"error":..., ...}` 信封，非 2xx 也带信封，需保留服务端原文错误。
- 本机 PATH 无 zlib CLI；dsh-scihub 当前 5 个工具、零第三方依赖、纯 `node:http(s)`，没有 `child_process`。
- dsh-scihub 已有的可复用件：`httpGet`（代理 CONNECT 隧道 + SSRF 防护 + 150MB 上限）、`naming.mjs`（人类可读命名 + 230 字节截断）、`writeUniqueFile`（原子不覆盖写）、`Config`/`resolveConfig`、`truncationReason`、`isChallenge`、镜像热更新与批量并发。

## 目标 / 非目标 / 反目标

**目标（本设计覆盖的能力，按版本分批交付）**
- Z-Library：登录态自检、搜索、书籍详情、下载、收藏列表、下载历史、账号配额、镜像诊断、删除历史记录。
- 本地电子书元数据：读取、在线查源、**写入内嵌元数据**（不是只改文件名）——EPUB 解 OPF（`node:zlib` 解压/重打 ZIP）改 `dc:title`/`dc:creator` 等主字段；PDF 改 Info 字典/XMP（增量更新）；并支持按新元数据重命名文件。官方 `ebookmeta` + `metasource` 体系是参考，先做 epub/pdf 常见字段。这是独立且较重的子工程，单独占 v0.6.1，不与核心搜索/下载混在一个版本。
- 复用 dsh-scihub 现有全部横切能力：代理、命名模板、原子写、截断/验证墙识别、有界并发。
- README/文档中明确致谢官方项目、标注非官方、版权归属与免责声明。

**非目标（明确不做）**
- TUI、主题配色、Kitty/Sixel 封面图形：终端 UI 在 DSH 模型工具语境无意义。
- Kindle 邮件推送、WeRead 二维码登录导入：各自是独立子系统（SMTP 配置 / 扫码登录），与「下载文献」主线无关，留作后续版本。
- 不调用、不安装、不依赖官方 zlib 二进制；不复制其会话文件。
- 不引入任何第三方 npm 依赖；不改 dsh.bundle 的 `- insert:` 结构。

**反目标（做什么就算失败）**
- 任何凭据出现在工具参数、工具输出、日志、README 示例或会话记录里。
- 破坏现有 5 个工具的语义或注册表（`scihub_pdf` / `scihub_batch` / `libgen_search` / `libgen_download` / `scihub_refresh_mirrors`）。
- 把「未登录」误报成「没找到书」，或把验证墙误报成 not_found。

## 约束

- 源码在 `E:\DshConfig\dsh-scihub`；Node ≥22；只用 `node:` 内置模块。
- 凭据只从 `process.env` 读：`ZLIB_EMAIL` + `ZLIB_PASSWORD`，或 `ZLIB_COOKIE`。**`ZLIB_COOKIE` 只接受内联串 `remix_userid=...; remix_userkey=...`**（不支持 Netscape cookie 文件路径——那需要额外解析且用户已选 env 方案）；域名只从 `ZLIB_DOMAIN` 取。两者都设置时 **`ZLIB_EMAIL/PASSWORD` 优先**（密码登录更稳、cookie 会在服务端轮换），否则用 cookie。用户在启动 DSH **之前**设置，插件运行时只读、不写、不回显。
- 登录态在内存中维护（模块级 session：userid/userkey/domain），每次调用惰性登录（首次需登录时自动用 env 登录一次）；不落盘 cookie。
- 域名：从 env `ZLIB_DOMAIN` 或内置可达域名列表（镜像诊断工具可探测）；默认域需实测确认，不能照抄过期域名。
- 下载仍受 `NO_PROXY`/代理与 SSRF 规则约束；CDN 下载剥掉 remix 凭据。
- 每个版本都要：离线 mock 测试全绿 → npm publish + tag + Release → 本机 remove/install → 目录 tarball PR。

## 方案比较（用户已选 B）

**A. 桥接官方 CLI**：在 dsh-scihub 里 `execFile` 调官方 `zlib --json`。工作量最小、功能最全，但引入外部二进制依赖和登录态耦合，且用户已否决。

**B. 原生重写 EAPI（选定）**：在 dsh-scihub 内用纯 JS 实现 EAPI 客户端，复用现有 HTTP/命名/写盘基建。零依赖、与现有工具共享代理与稳健性能力、可独立发版；代价是必须逐步移植协议与元数据逻辑，Kindle/WeRead/TUI 不在第一波。

**C. 注册官方 MCP server 并列使用**：不是整合，用户已否决。

## 决定下来的实现方式（builder 按此施工）

### 1. 新模块 `lib/zlib-api.mjs`

- `getSession()`：读 env，惰性登录；返回 `{userid, userkey, domain}` 或抛带明确中文信息的错误（`未配置 ZLIB_EMAIL/ZLIB_PASSWORD 或 ZLIB_COOKIE`）。
- `eapiRequest(method, path, {form, query, auth=true})`：封装 POST form / GET query；固定 header `source: android`、`Accept: application/json`、UA；带 `remix-userid`/`remix-userkey` header + cookie；解析 `success` 信封，非 2xx 保留服务端 `error`；识别会话失效 → 抛 `SESSION_EXPIRED`。
- `zlibSearch(query, opts)` / `zlibGetBook(ref)` / `zlibDownload(ref, outDir, opts)` / `zlibProfile()` / `zlibSaved(page)` / `zlibHistory(page)` / `zlibDeleteHistory(ref)` / `zlibCheckDomains()`。
- `zlibDownload`：解析 `/file` 链接 → 下载时剥凭据头、带 Referer → 共用 `truncationReason` + `isPdf` + `writeUniqueFile`（扩展名从响应头/魔数判定）+ `buildFileNameStem`（用书名/作者/年份）。
- 复用现有 `httpGet` 需先做最小扩展：支持 `method`、`headers`、`body`、返回响应头（保持现有签名向后兼容，老测试不动）。

### 2. host.mjs 注册新工具（分批）

- **v0.6.0（Z-Library 核心）**：`zlib_status`（只报登录态与配额概要，零凭据参数）、`zlib_search`、`zlib_get_book`、`zlib_download`、`zlib_profile`、`zlib_saved`、`zlib_history`、`zlib_check_domains`、`zlib_delete_history`。
- **v0.6.1（元数据）**：`zlib_meta_read`、`zlib_meta_lookup`、`zlib_meta_preview`（只返回拟改字段的 diff，不写盘）、`zlib_meta_commit`（按 preview 返回的 `token` 写内嵌元数据 + 可选重命名）。DSH 模型工具是一次性调用、无交互确认步骤，故采用「预览 + 短效 token 提交」两步协议：token 是内存态 map 的随机键（5 分钟过期、一次性），不含任何凭据。虽然多一个工具，但这是"写前展示 diff"在工具 API 里唯一诚实的落地方式。
- **v0.7.0（可选，需用户再说）**：Kindle / WeRead 子系统。
- 每个工具：`isConcurrencySafe` 明确、超时合理（搜索 180s / 下载 600s）、`presentCall` 与 `render` 输出人话。
- **状态词表**：扩展现有 STATUS 常量，新增 `not_configured`（env 缺凭据）、`session_expired`（登录态失效）、`domain_unreachable`（无可达域名）、`quota_exhausted`（当日配额用尽）。反目标要求「未登录」与「没找到书」机器可区分，故不全部折叠成 `error`+message；`render` 对每种新状态给明确中文处置指引（配 env / 重登 / 换域名 / 明天再下）。下载前的配额检查用 `get_profile` 的 `quota_known` 判定，未知时不当作耗尽。

### 3. 测试

- `test-zlib.mjs`：本地假 EAPI server，覆盖登录（含失效）、搜索参数与信封错误、详情、收藏/历史/配额、下载剥凭据头 + 命名 + 原子写、镜像诊断、零凭据参数断言（扫注册表 schema 不含 email/password/cookie）。
- 凭据用测试专用 env 注入，断言输出里不含凭据值。
- 全量 7+ 套测试跑绿才发版。

### 4. 文档与法律

- README 新增「Z-Library（原生 EAPI 集成）」章节：env 设置方法（不含示例密码）、工具表、域名选择、配额提示、非官方声明。
- 致谢：明确写着「Z-Library 协议与功能设计参考开源项目 heartleo/zlib（MIT，https://github.com/heartleo/zlib），本项目为独立非官方实现，不隶属于 Z-Library 或 heartleo/zlib，版权归各自所有者；使用风险与合规性由用户自行承担」。
- locale/en.json、zh.json、package.json description 同步。

### 5. 发版与目录

- 每个版本跑完整发版流水线；目录条目 tarball 另开小 PR；描述文案同步更新（五个工具→更多）。

## 留给实现者的取舍（builder 可自行决定，已在文档标注为我的调用）

- 默认域名取值：实现时以 `zlib doctor` 式的实时探测结果为准，硬编码列表只作为候选、不作为承诺。
- 会话缓存有效期：内存态惰性登录即可，不做定时刷新。**（reviewer 确认：合理工程判断，我已定为不做定时刷新）**
- 元数据查源优先级：以官方 `metasource` 的默认顺序为准，先覆盖 epub/pdf 主字段。
- 错误文案一律中文、人话，不暴露原始 JSON 结构给用户（符合用户 GUI 口径）。

## Builder check 结论（2026-11-26，独立实现者视角 reviewer 提出 4 问，已在此收口）

1. `zlib_meta_edit` 写入范围 → 定为**写内嵌元数据**（EPUB OPF / PDF Info+XMP）+ 可选重命名，独占 v0.6.1（见「目标」与 v0.6.1 工具表）。
2. 「写前展示 diff 确认」→ DSH 工具无交互确认，改为 `zlib_meta_preview` + `zlib_meta_commit` 两步协议 + 短效一次性 token（见 v0.6.1 工具表）。
3. 新失败模式的状态词 → **扩展 STATUS 常量**新增 4 个值，不折叠成 `error`+message（见「状态词表」）。
4. `ZLIB_COOKIE` 语义 → 只接受内联 `remix_userid=...; remix_userkey=...` 串，域名只从 `ZLIB_DOMAIN`，email/password 优先（见「约束」）。

以上 4 条均为我在设计内做的调用（基于用户已选定的「原生重写 + env 凭据」与既有偏好），不是新增的用户决定；若用户批准时对各条无异议，即按此施工。

## 验收标准

1. `node --check` 全绿；全部离线测试 ALL PASS；测试断言覆盖零凭据泄漏。
2. mock ctx 注册工具数正确、schema 无凭据字段。
3. 真机 Z-Library 下载由用户自己在终端配好 env 后验证（Agent 不代输、不猜密码）。
4. npm/GitHub/Release/本机四端版本一致；目录 tarball PR 已提（CI 结果由维护者处理）。
5. README 致谢与非官方/版权/免责声明齐全。
