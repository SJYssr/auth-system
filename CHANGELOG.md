# 版本变更记录

所有对外可见的变更都记录在本文件。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 商用流程与升级

- 修复订单发货在关联新卡密时回滚的问题。已有明文卡在升级时会先校验、回填摘要和密文，再清除明文。遇到冲突会报告记录 ID 并中止。
- 后台按角色和资源归属检查操作权限。查看卡密的角色需额外取得导出权限才能读取完整卡号。
- 管理员改密或被禁用后，原设备会话立即失效。管理员个人设备的撤销路径迁至 `/api/admin/sessions/me/:id` 和 `/api/admin/sessions/me/all`。
- 卡密事件通过 `data.card_id` 关联授权。升级会清洗历史审计和推送记录。无法关联原卡的未送达事件保留为归档记录，详见 [SDK 说明](sdk/README.md)。
- 默认容器使用 Node.js 24 和独立 MySQL 备份卷。商业回归、正式旧库升级和从备份恢复授权订单均已纳入发布前 CI。反向代理、端口绑定与异机备份配置见 [部署指南](docs/deployment.md)。

### 安全（上线前阻断项修复）

- **移除 `GET /api/setup`**：该接口在 `admins` 表为空时会向匿名请求返回超管创建凭据，等于给了任何人接管机会。现在唯一入口是带外口令 `POST /api/setup`（校验服务端 `SETUP_TOKEN`，恒定时间比较，未配置即整体关闭），并在事务内 `SELECT COUNT(*) ... FOR UPDATE` 防并发抢注。
- **卡密明文不再落库**：`cards.card` 列改为恒为 NULL（迁移 014、016），创建/查询/展示全部改走 `card_hash`(HMAC) + `card_ciphertext`(AES-256-GCM)；列表搜索改为整卡 HMAC 精确匹配 + 后四位后缀模糊匹配；操作日志 `target_name` 只记掩码。
- **验证码只存摘要**：`captchas.captcha_code` 改为 HMAC-SHA256 摘要（迁移 `015_captcha_hash.sql`），校验用 `timingSafeEqual`，存量验证码作废。
- **依赖漏洞清零（生产依赖）**：`express` 升 4.22.3（修复 `qs` DoS）、`sanitize-html` 与 `dompurify` 升级（修复 XSS 绕过）、`nodemailer` 升 10.4.0；`client` 侧 `vite`/`rollup`/`follow-redirects`/`vitest` 同步升级。`npm audit --omit=dev` 现为 0 漏洞。
- **`TRUST_PROXY` 默认改为 `false`**（失败关闭）：未显式声明代理拓扑时不再信任 `X-Forwarded-For`，按 IP 的登录防爆破限流无法被伪造头绕过；反代部署需显式设 `TRUST_PROXY=1`。
- **`/metrics` 加鉴权**：配置 `METRICS_TOKEN` 时要求 Bearer；未配置时只允许回环地址访问。
- **备份脚本去 shell 拼接**：`mysqldump` / `gzip` 改为 `spawn` + 参数数组，口令走 `MYSQL_PWD` 环境变量（不再出现在命令行/`ps`），备份文件 `0600`、目录 `0700`；恢复演练改为流式统计表数。
- **限流存储 fail-open 升级告警**：连续 3 次不可用时输出 `[SECURITY ALERT]`，避免"DB 抖动 → 限流失效 → 被爆破"全程静默。

### 修复（仪表盘统计）

- **仪表盘 KPI 恒为 0、最近激活记录显示「未知类型 / -」**：`dashboardService.getStats` 把 `pool.execute()` 返回的 `[rows, fields]` 外壳当成了行数组——`overview` 取到 `undefined` 计数、`recent_cards` 甚至把 field 元数据当成一条记录返回。改为各查询统一取 `[0]`（`scalar()` 辅助函数），并为该形状补 3 条回归测试 `server/test/dashboard.test.js`。
- 顺带把两个 ECharts 图例从默认底部移到顶部，避免与 x 轴应用名重叠。

### 修复（时间展示统一）

- **全站时间统一为 `2026年11月08日 19:20:04`**：新增 `client/src/utils/datetime.js`（`formatDateTime` / `formatDate` / `parseDateTime`），删除 6 处各自重复的本地 formatter（卡密、版本、会话、Webhook、仪表盘、管理员、文档面板），列表列、详情弹窗、日志详情、CSV 导出全部走同一格式。
- **时区解析统一**：后端 ISO 字符串按 UTC 换算本地时区；`YYYY-MM-DD HH:mm:ss` 形式按本地时间解析（旧版 Safari 直接 `new Date()` 会得到 Invalid Date），并校验 13 月/99 日这类非法值不再被顺延成别的日期。
- **日期选择器显示格式**同步为 `YYYY年MM月DD日 HH:mm:ss`（`value-format` 仍保留 `YYYY-MM-DD HH:mm:ss` 供后端消费）。
- 顺带修掉 `isExpired` 的判断：统一走 `parseDateTime`，避免 Safari 下过期卡密判定失效；CSV 文件名改用本地日期（原先 `toISOString()` 在凌晨 0-8 点会差一天）。

### 修复（后台列表页）

- **卡密管理 / 版本管理未选应用时永久转圈**：`useListPage` 的 `loading` 初值由 `true` 改为 `false`，页面挂载时无条件走一次数据流（未选应用由 fetcher 直接返回空集），空态正常显示「请选择应用」。
- **迁移前生成的历史卡密在列表里号码空白**：`decorateCard` 在 `card_ciphertext` 为空或解密失败时回落到已废弃的 `card` 列，避免老数据整列为空。
- **限流 keyGenerator 兼容 IPv6**：改用 `express-rate-limit` 的 `ipKeyGenerator` 归一化地址，消除启动告警，同时堵住同一 IPv6 /64 前缀绕过按 IP 限流的口子。

### 升级说明

- 升级到本版本后首次启动会自动执行 014 / 015 两个迁移：清空 `cards.card` 明文、作废存量验证码（用户重新点一次验证码即可）。无需停机，但建议先跑一次备份。
- 若此前依赖 `/api/setup` 引导页初始化，请改用 `INITIAL_ADMIN_*` 环境变量，或配置 `SETUP_TOKEN` 后 `curl -X POST /api/setup`。

## [1.2.0] - 2026-09-20

### 新增

- **产品分类体系**：新增 `categories` 表与 `apps.category_id`（FK，删分类自动回到未分类）；后台「网站设置 → 产品分类」维护（超管）、应用创建/编辑/列表支持分类字段与过滤；前台新增 `GET /api/public/categories`，公开应用列表/详情携带 `category_name`，「产品中心」侧栏按分类过滤。
- **管理员账号到期邮件提醒**：配置 SMTP（`SMTP_HOST`/`SMTP_USER`/`SMTP_PASS` 等，Docker 部署同样透传）后，普通管理员账号进入到期前窗口（`ADMIN_EXPIRY_REMIND_DAYS`，默认 7 天）即自动发送提醒邮件，同一账号 24 小时内最多一次（`admins.expiry_reminded_at` 原子认领，多实例不重复发送）；未配置 SMTP 时功能自动关闭。
- **Webhook 投递记录与自动重试**：每次推送写入 `webhook_deliveries`（状态/尝试次数/响应码/最后错误）；失败按 30s→1m→5m→30m→1h 指数退避自动重试，最多 6 次尝试；重试 worker 以 `FOR UPDATE ... SKIP LOCKED` 认领任务，多实例部署不会重复投递；新增 `GET /api/admin/webhooks/:id/deliveries` 与手动重试接口，后台 Webhook 页新增「投递记录」弹窗；投递记录保留 14 天自动清理。
- **多实例部署支撑**：接口限流（`rate_limits` 表，按限流器前缀隔离计数）与图形验证码（`captchas` 表）改为 MySQL 共享存储，多副本部署共享状态、计数不再随重启清零；存储故障时限流 fail-open 放行。
- Webhook `ping` 测试事件同样落投递记录，测试结果可追溯。

### 安全

- **移除卡密会话 token 的历史明文兼容比对**（`cardTokenMatches`）：所有校验点只认 SHA-256 哈希。v1.1.0 升级前签发的存量明文会话将失效，客户端重新登录即可（与 v1.0.0 管理员 token 哈希化的升级语义一致）。

### 修复

- CI 头部注释与 `docs/development.md` 中「UI 冒烟套件未纳入 CI」的过时表述（ui-smoke job 早已运行全部 4 个套件）。
- `docs/openapi.json` 的 `info.version` 停留在 1.0.0，现与项目版本对齐。
- SDK：Python `announcement()` 中恒真的冗余条件表达式；Java/C# SDK 对 HTTP 429（限流）未特判——现统一映射为 `-1009`，与 Python 行为一致。

### 优化

- e2e 测试工程自洽：`e2e-test/package.json` 补齐 dotenv/mysql2/bcryptjs 依赖声明（不再借用 server 的 node_modules），全部套件默认端口统一为 3100（与 CI 一致），admin-seed.js 执行时回显目标数据库地址（环境变量未传时会回退读 server/.env，可能指向远程库），新增 11 条产品分类断言（test-card-flow 56 条、test-api 19 条）。
- `.gitignore` 覆盖 `__pycache__/`、`*.pyc`。
- 单元测试新增 webhook 退避曲线与管理员到期提醒判定（`shouldRemind`/`buildReminderMail`）用例，共 13 项。

## [1.1.0] - 2026-09-19

> 本版本起打 `v*` tag 即自动发布 Docker 镜像（GHCR）与 GitHub Release。自 1.0.0 以来的安全加固、平台化功能与工程化改进见下。

### 新增

- **在线会话管理面板与远程踢下线（kill switch）**：`GET /api/admin/sessions` 在线会话分页列表（卡密/机器码/应用过滤，owner 隔离）；`DELETE /api/admin/sessions/:id` 踢下线即时生效并留痕审计日志；后台新增「在线会话」页。
- **Webhook 事件系统**：订阅 `card.activated`/`card.disabled`/`card.enabled`/`card.deleted` 事件，HMAC-SHA256 签名投递（`X-Webhook-Signature`），支持 ping 测试；后台新增「Webhook 推送」页；webhooks 表（schema 增量段落 v2.4）。
- **开发者生态**：OpenAPI 3.0 客户端 API 契约（`docs/openapi.json`，服务端托管于 `/openapi.json`）；**Python/C#/Java 零依赖客户端 SDK**（`sdk/`，含心跳线程、错误码映射、接入指南、机器码生成建议、Webhook 验签示例）。
- **发布自动化**（`release.yml`）：推送 `v*` tag 自动构建并推送 Docker 镜像到 GHCR、创建 GitHub Release。
- **开源治理文件**：SECURITY.md（漏洞私下披露流程）、CODE_OF_CONDUCT.md。

### 修复

- **前端已知问题集中修复**：应用管理页加载失败时表格 loading 永远卡死（无 try/finally + 未处理 Promise 拒绝）；仪表盘「收入趋势」图实际是按应用名汇总的柱状图，图题/函数名与数据语义全部错位（更名为「各应用收入分布」并修正指标卡栅格 4→3 列）；站点设置中的「登录页背景图」配置前端从未消费（现在登录页正确应用）；操作日志清理调用残留的「后端未实现」404 兼容层掩盖真实错误（该接口早已上线）；「清理无效参数」按钮名不符实（改为「重置筛选」）；移除死导入与指向不存在字段的表单校验规则。

### 安全

- **UI 冒烟测试去桩服务器化**：登录态改为 `admin-seed.js` 预置确定性 token 注入 localStorage，不再依赖未入库的 3001 桩服务器与验证码万能码（不引入任何后端测试后门）；顺带修正 test-permissions.js 用超管账号测「普通管理员菜单」的错位断言。
- **四个 Playwright 套件的退出码真实反映失败**（原先一律 `process.exit(0)`，回归无法拦截），并纳入 CI（ui-smoke job），README 路线图完成两项。

### 优化

- **前端列表页统一数据流**：新增 `useListPage` composable（loading/分页/搜索重置/错误兜底一处实现），ApiList、ErrorCodes、Apps、Versions、AdminLogs、Cards 六个页面全部接入，删除约 200 行逐页复制的重复逻辑；AdminLogs 分页字段（current/pageSize/total）收敛到统一契约；修复重构中暴露的日志页初始化引用已删函数问题。
- **Admins.vue 接入 service 层**：8 处硬编码请求 URL 全部收口到 `superAdminService`，不再绕过统一封装直连。
- **vitest 前端单测**：`useListPage` 5 项用例（分页契约解析/筛选合并/页码重置/错误恢复），接入 CI lint-and-unit job。
- **Element Plus 按需自动引入**（unplugin-auto-import/components），移除全量组件与 290+ 图标全局注册，前端 JS gzip 产物 580KB → 431KB（-26%）；`v-loading` 指令与字符串引用的菜单图标单独注册。
- **移除全站 10 处人为 `delay(100)`**：此前为 loading 动画好看而人为拖慢每次搜索/翻页。

### 安全

- **卡密会话 token 改为 SHA-256 哈希入库**（与管理员 token 同策略）：数据库泄露不再等于全体客户端会话泄露。存量明文会话兼容比对，可在过渡后移除；**行为变更**：同设备复登由「返回原 token」改为「轮换发放新 token，旧 token 立即失效」（哈希不可逆，无法回传原文）。
- **后台卡密列表/详情不再下发 `token`/`token_expires_at`**：原先 `SELECT c.*` 会把客户端活跃会话凭据带到前端。
- **过期卡密不再能借有效会话续命**：心跳与同设备复登现在校验 `expires_at`，过期即返回 -1005（此前卡密过期后只要会话未过期、心跳不断即可无限使用）。
- **`trust proxy` 可配置**：新增 `TRUST_PROXY` 环境变量（默认仍为 1 适配单层反代）。进程直接暴露公网时请设为 `false`，否则可被伪造 `X-Forwarded-For` 绕过按 IP 限流。
- **应用文档服务端消毒**：保存 intro/deploy 文档时用 sanitize-html 白名单消毒，不再仅依赖前端 DOMPurify。
- **CSP 收紧**：`script-src` 去掉 `unsafe-inline`（构建产物全部为同源外链脚本，含动态内联事件一并被 `script-src-attr 'none'` 拦截）。

### 优化

- **管理员会话滑动续期**：活跃使用不再固定 24 小时被强制下线（锚点按小时节流刷新，单次登录最长有效期仍为 24 小时不动）。
- **`/health` 增加数据库连通性探测**：DB 不可达时返回 503，Docker healthcheck 不再误报健康。
- **公网 IP 探测非阻塞**：不再拖慢启动（离线环境原先最多阻塞约 12 秒），探测完成后异步补充 CORS 白名单。
- **批量生成卡密改多行 INSERT**：100 张卡从 100 次数据库往返降为 2 次；并发卡号冲突整批回退逐条插入；新增面值/点数入参校验。
- **仪表盘统计并行执行**：9 条相互独立的查询由串行 await 改为 `Promise.all`。
- **心跳保活快路径合并为单条 UPDATE**：未命中再走慢路径区分 -1004/-1006/-1005/-1002。
- **全局限流收窄到 `/api` 路径**：静态资源不再占用 200 次/分钟配额。
- **`cards` 表新增 `(owner_id, created_at)` 复合索引**：归属过滤 + 按创建时间排序的常用查询免 filesort（schema 增量段落已附 ALTER 语句）。
- **抽取 `utils/quota.effectiveLimit`**：统一 5 处「基础配额 + 临时套餐」的 DECIMAL 字符串相加逻辑，配套单元测试防止 `2 + '0' = '20'` 类回归。
- **工程化**：新增 ESLint（`npm run lint`）与 node:test 单元测试（`npm test`），CI 增加 lint-and-unit job；Makefile 增加 `lint`/`unit` 目标；删除根目录 724KB 的架构图 HTML 冗余文件与 `validateToken` 死代码。
- **前端重构**：`AppDetail.vue`（1788 行）拆分为 `pages/app-detail/` 下的 `AppHeaderCard`/`AppDocPanel`/`AppFeatureGrid` 三个子组件，删除约 700 行模板中不存在的死 CSS（旧购买弹窗、遗留按钮、被 `:deep()` 取代的文档排版规则）；`Products.vue`（1013→728 行）删除永远不可达的旧版详情弹窗（`detailVisible` 无处置 true，卡片点击实为路由跳转）与分类导航残留样式。经 Playwright 冒烟（9/9）、标签页切换/搜索/筛选交互与拆分前后整页截图对比验证，渲染逐像素一致。

### 修复

- **SQL 侧时间与 JS 侧 `+08:00` 口径不一致**：连接池每个物理连接初始化时 `SET time_zone = '+08:00'`，使 `NOW()`/`INTERVAL` 与 JS Date 写入的 DATETIME 同口径。此前在 UTC 时区的 MySQL（如官方 docker 镜像）上，token 有效期被隐性缩短 8 小时（24h→16h）、`expires_at` 与 `NOW()` 的比较整体错位。
- **默认管理员密码不可知**：初始 schema 的 admin 账号密码明文无从查证，新部署无法登录。种子数据改为文档化默认密码 `admin / Admin@123456`（README 已注明，首次登录后应立即修改），schema 注释附自定义初始密码的生成方式。

### 修复

- **中文数据整站乱码**：官方 mysql:8 镜像等环境下客户端默认 `character_set_client=latin1`，导入 UTF-8 的 schema.sql 时中文被双重编码入库。schema.sql 现内置 `SET NAMES utf8mb4` 强制会话字符集，任何导入路径均正确；seed 文件同步修复；`docs/deployment.md` 新增「数据乱码的预防与修复」专节（含 HEX 鉴别方法与逐列修复 SQL）。

### 新增

- 客户端心跳保活接口 `POST /heartbeat`：校验有效会话并将 token 有效期延长 24 小时，过期返回 -1002 提示重新登录（schema 增量段落含 API 文档种子数据）。

### 优化

- 分页参数 `pageSize` 上限 200，防止全表拖取。
- 所有 LIKE 模糊搜索转义 `%`/`_` 通配符，用户输入按字面匹配。
- 版本号格式（x.y.z）服务端校验。
- 前端：路由组件全部懒加载、ECharts 按需引入，显著压缩构建产物；移除未使用的 `crypto-js`/`md5` 依赖。
- 产品中心：过滤/翻页不再重复请求服务端；移除无数据来源的分类导航占位。

## [1.0.0] - 2026-09-19

首个正式版本：决定开源（[MIT](LICENSE)），完成对公开仓库工程化标准的对齐，并集中修复一批功能缺口、数据一致性缺陷与安全加固。

### 新增

- 应用文档：`app_docs` 表 + `GET/PUT /api/admin/apps/:id/docs` + 后台编辑弹窗，前台应用详情页渲染（DOMPurify 消毒）。
- 操作日志清理：`DELETE /api/admin/logs`（按天数/全部，仅超管），日志写入改为非致命。
- Docker 一键部署：`Dockerfile`（多阶段构建）+ `docker-compose.yml`（MySQL 自动导入 schema、健康检查）。
- CI：GitHub Actions 自动运行 API 测试套件（MySQL 服务容器 + 构建 + 启动 + 断言）。
- 卡密全链路测试 `test-card-flow.js`（28 断言）；`docs/` 文档（部署/开发）、`ARCHITECTURE.md`、`CONTRIBUTING` 与 Issue/PR 模板、dependabot、Makefile。

### 修复

- **配额计算失效**：mysql2 对 DECIMAL 返回字符串，`2 + '0'` 拼成 `'20'`，导致全部配额/套餐上限放大十倍（5 处统一 `Number()` 转换，测试锁定）。
- 删除应用静默级联删除全部卡密：确认框明确提示影响数量。
- 删除管理员造成资源悬空：事务内将名下应用/卡密转移给操作者。
- 仪表盘统计漏周卡（分布与收入）。
- 前台公开接口不过滤状态且返回全部字段：改为仅启用应用 + 字段白名单。
- 管理员「启用/禁用」无 UI 入口；日志清理按钮调用不存在的接口；前台无产品页导航。
- 日志页日期筛选 UTC 偏移；卡密/版本页跳转后选择器不回显应用名。
- 批量生成卡密冲突重试耗尽时静默少发；批量操作无部分成功反馈。
- 审计日志缺口（删应用/卡密增改删/网站配置）。
- 错误码字典 `-1008` 与实际含义不符（修正为「版本不匹配，需强制更新」）。

### 安全

- 管理员 Token 改为 SHA-256 哈希入库（升级后所有会话一次性失效，需重新登录）。
- 卡密首激 owner 行 `FOR UPDATE`；创建应用配额校验与插入同事务，消除并发超限竞态。
- CSP 移除 `unsafe-eval`；前台外链协议白名单拦截 `javascript:` 注入。
- 配额入参校验（≥ -1 整数）；给不存在管理员发放套餐被拒。
- 403 不再清除登录态（仅 401）；优雅停机与进程级异常兜底。

[1.2.0]: https://github.com/SJYssr/auth-system/releases/tag/v1.2.0
[1.0.0]: https://github.com/SJYssr/auth-system/releases/tag/v1.0.0
