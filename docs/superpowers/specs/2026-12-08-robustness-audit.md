# dsh-scihub 跨平台 / 鲁棒性核查发现（2026-12-08）

> 本文件是 v0.6.2 修复的权威依据。每条发现均由 controller 亲自复现（本地探针 / Windows 语义实测），非照搬子代理报告。范围由用户在 UI（fix_scope）选定：**安全 2 项 + 可用 4 项**，共 6 项。低危与 M2/M3/M4 明确排除在本版之外。

## 基线与约束

- 仓库：`E:\DshConfig\dsh-scihub`，HEAD `0e1a94a`，package version `0.6.1`，engines `node >=22`。
- 本机 Node `v24.15.0`；12 套离线测试（`test-naming/integration/libgen/proxy/optimizations/refresh/http-methods/zlib/ebookmeta/metasource/zlib-meta/zlib-meta-tools`）在当前 Node 下全绿。
- 本版目标：`0.6.2`。只改下列明确列出的文件；18 个工具的名称/签名、致谢声明、零第三方依赖、GET 向后兼容均不得破坏。

## 范围内：6 项必修

### S1（高危·安全）重定向凭据泄漏
- 位置：`lib/http.mjs:224-234` 的 `onResponse` 重定向分支 `resolvePromise(httpGet(next, options, redirectsLeft - 1))` 把整个 `options` 原样递归；`lib/zlib-api.mjs:175-203` 的 `eapiRequest` 把 `remix-userid` / `remix-userkey` / `cookie` 放进 headers，method 为 POST。
- 实测：本地假服务器 `/start` 返回 `302 Location:/leak`，`/leak` 收到 `POST` + `x-secret:SUPERSECRET` + `cookie:remix_userkey=LEAKME` + body 原样重放。
- 要求：重定向时（a）301/302/303 强制转 GET 并丢 body；（b）跨 host 跳转剥离凭据类头（`cookie`/`authorization`/`proxy-authorization`/`remix-userid`/`remix-userkey` 及 `x-*` 自定义头）；（c）纵深防御：EAPI 请求遇到跨站重定向直接拒绝。注意 `assertSafeDerivedUrl` 允许公网跨 host 跳转是刻意为 CDN 保留的口子，不能一刀切禁止跨站，只能剥离凭据。

### S2（高危·安全）IPv4-mapped IPv6 SSRF 绕过
- 位置：`lib/http.mjs:37-58` 的 `isPrivateHost` 用字符串前缀数组枚举，只认点分十进制的 `::ffff:` 形式。
- 实测：`isPrivateHost('[::ffff:7f00:1]') === false`（等于 `127.0.0.1` 却放行）；`assertSafeDerivedUrl('http://[::ffff:7f00:1]/x.pdf','public.example.com')` 放行。对照：`isPrivateHost('::ffff:127.0.0.1') === true`（点分形式正确拦截）。
- 要求：把 IPv4 判定抽成数值化函数并复用；对 `::ffff:` 前缀，无论后续是点分十进制还是十六进制分组，都解析为 4 字节后套用同一 IPv4 私网规则。保留现有公共 IPv6 前缀（`fc`/`fd`/`fe8`-`feb`）与 localhost/local/internal 规则。

### U1（高危·版本契约）crc32 与 engines 不匹配
- 位置：`lib/ebookmeta.mjs:13` 静态具名导入 `import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'`；`package.json` engines `node: ">=22"`。`zlib.crc32()` 自 Node 22.2.0（及 20.15.0）才有。
- 影响：Node 22.0/22.1 满足 engines 声明，但 ESM 链接期抛 `does not provide an export named 'crc32'`，`host.mjs` 整条模块图加载失败，18 个工具全挂。
- 要求：采用**彻底修**——不提高 engines 门槛（保持 `>=22`），改为 namespace import + 惰性检测，缺失时启用纯 JS CRC32 表回退（设计文档 `docs/superpowers/plans/2026-11-26-zlib-metadata.md:124` 原本就要求 fallback）。测试须能覆盖回退分支。

### U2（中危）逗号分隔 ZLIB_DOMAIN 被拼坏
- 位置：`lib/zlib-api.mjs:135` 的 `getSession` 与 `:167` 的 `eapiRequest` fallback 用完整 `env.ZLIB_DOMAIN` 调 `normalizeDomain`；而 `zlibCheckDomains`（`:388-405`）先 split(',')。
- 实测：`normalizeDomain('https://a.example,https://b.example') === 'https://a.example,https'`。
- 要求：新增取首个有效域名的 helper，`getSession` 与 `eapiRequest` 的 domain fallback 都用它（split(',') 后逐个 normalize，取第一个非空）。域名探测列表逻辑不变。

### U3（中危）硬链接发布无 fallback
- 位置：`lib/host.mjs:1301-1334` 的 `writeUniqueFile` 用 `link(tmp, path)` 做原子发布，catch 中仅 `EEXIST` 放宽、其余直接 throw。
- 影响：FAT32/exFAT、部分 SMB/NFS、云同步目录不支持硬链接，抛 `EPERM`/`ENOTSUP`/`EXDEV`/`EMLINK` 时所有下载失败。（"跨设备"不成立——tmp 与目标都在同一目录。）
- 要求：对不支持硬链接的错误码降级为 `copyFile(tmp, path, COPYFILE_EXCL)`（同样是 create-if-absent 原子语义），沿用既有的同字节复用与 `(n)` 后缀逻辑。

### U4（中危）Windows 上目标被占用时 rename 失败无重试
- 位置：`lib/ebookmeta.mjs:360-370` 的 `atomicReplace` 用 `rename(tmp, path)`，catch 只 unlink + rethrow。
- 实测：Windows 上 `rename` 覆盖"已存在且关闭"的目标正常（MoveFileEx REPLACE_EXISTING）；**仅当目标被其他进程打开**时抛 `EPERM`。所谓"Windows 目标存在即失败"是误报。
- 要求：对 `EPERM`/`EBUSY` 做有限次退避重试（有上限，不能无限挂）。重命名函数须可注入以便离线测试模拟占用。

## 范围外：明确不修（记录备查）

- M2 `extractFileUrl` 用 `http://` base 致协议相对 URL 降级明文；M3 httpGet 无绝对 deadline；M4 不处理 `Content-Encoding`；L1 Windows 系统代理；L2 代理密码 `decodeURIComponent` 抛 URIError；L3 mirrors 非原子写；L4 cachedSession 无并发锁；L5 `raw.slice(0,200)` 回显；F-03 `renameByMeta` TOCTOU。
- 非缺陷：命名层（ILLEGAL_RE / 230 字节截断 / 保留设备名 / 长路径）实测健壮；并发批处理无竞态；发布包 18 工具 / 致谢 / 版本一致。

## 验收

- 每条修复必须有 RED→GREEN 的离线回归测试（S1/S2 新增 `test-http-security.mjs`；U1/U4 扩展 `test-ebookmeta.mjs`；U2 扩展 `test-zlib.mjs`；U3 扩展现有 host 测试）。
- 全部 12+ 套离线测试在 Node v24 下全绿；`npm pack --dry-run` 产出 0.6.2 且包含新增测试。
- `README` 致谢四要素（heartleo/zlib MIT + UNOFFICIAL + 版权归属 + 免责声明）逐字保留；18 工具名与零依赖不变。
