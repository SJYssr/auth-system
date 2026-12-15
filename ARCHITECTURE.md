# 系统架构

面向软件发行商的卡密授权管理平台。本文描述分层结构、核心数据模型与关键设计决策；交互式架构图在本地 `architecture/` 目录（不入库）。

## 总体分层

```
┌────────────────────────────────────────────────────────────┐
│  client/  Vue 3 + Element Plus + Pinia                     │
│  ├─ 公开端 (pages/)     登录 / 产品中心 / 应用详情          │
│  └─ 管理端 (admin/)     仪表盘 / 应用 / 卡密 / 版本 / ...   │
└──────────────┬─────────────────────────────────────────────┘
               │ 同源 HTTPS（开发模式由 Vite 代理 /api）
┌──────────────▼─────────────────────────────────────────────┐
│  server/  Node.js + Express                                │
│  ├─ routes/   root(卡密客户端) / public(前台) / admin(后台) │
│  ├─ middleware/  auth（Token 哈希校验 + 到期 + 24h 会话）   │
│  ├─ services/  业务逻辑（事务、行锁、配额、审计日志）       │
│  │             + Webhook 重试 worker / 到期邮件提醒任务     │
│  └─ config/    MySQL 连接池（timezone +08:00）             │
└──────────────┬─────────────────────────────────────────────┘
               │
        ┌──────▼──────┐
        │  MySQL 8.0  │  admins / apps / cards / app_versions /
        └─────────────┘  app_docs / logs / datas / apis /
                         error_codes / admin_plans / categories /
                         webhooks / webhook_deliveries /
                         rate_limits / captchas
```

## 三类 API 面

| 面 | 前缀 | 认证 | 响应风格 |
|---|---|---|---|
| 卡密客户端 | `/`（根路径，如 `/login`、`/expiry`） | 无（卡密 + 机器码 + Token） | 兼容旧 Java 端：`{errcode}` / text |
| 前台公开 | `/api/public` | 公开内容，订单用查询密钥，管理会话用于初始化 | `{success, data, message}` |
| 后台管理 | `/api/admin` | HttpOnly Cookie 或脚本 Bearer，生产强制 MFA | `{success, data, pagination}` |

## 核心数据模型

- **admins** 记录角色关联、账号状态、有效期和基础配额。**admin_sessions** 存会话摘要、MFA 验证状态和复核期限，空闲 24 小时、绝对 7 天。**admin_factors** 存加密因子。**security_journal** 用独立的 HMAC 链保存审计事件。
- **apps** — 应用；`softid` 18 位随机标识即客户端入口；`owner_id` 归属（非超管只能操作自己的资源）；`version`/`force_update` 由 `app_versions` 经 `syncAppVersion` 单向同步；`category_id` 指向产品分类（FK，删分类自动置 NULL）。
- **categories** — 产品分类（平台级字典，超管维护）；前台产品中心按其过滤。
- **cards** 通过带密钥的摘要检索，卡号以认证加密密文保存。首激计算到期并绑定设备，在线令牌有效期 24 小时。作废卡保留追溯记录，退出用量和激活面值统计。
- **products / orders / order_cards** 关联商品、购买时的价格与授权快照以及历次交付。待确认预留 30 分钟，交付时转为卡密占用。历史无预留卡按原规则在首激校验可用额度。
- **sales_ledger / ledger_checks** 分别记录人工核销的收支和历次对账。**order_support / order_replacements** 记录售后与补发。补发沿用原授权实例和绑定。整单退款登记撤销当前交付并释放额度。见[操作指南](docs/manual-commerce.md)。
- **admin_plans** — 临时配额套餐；有效期内 `SUM(delta)` 叠加到基础上限。
- **app_docs** — 应用文档（intro/deploy），公开详情页 DOMPurify 消毒后渲染。
- **webhooks / webhook_deliveries** — 事件订阅与投递记录；投递失败按指数退避自动重试，重试 worker 用 `SKIP LOCKED` 认领。
- **rate_limits / captchas** — 限流计数与验证码的共享存储，多实例部署可用。
- **logs** — 审计日志；敏感字段脱敏，写入失败不阻断业务。

## 关键设计决策

| 决策 | 位置 | 理由 |
|---|---|---|
| 卡密首激用事务 + 行锁（`FOR UPDATE` 锁卡行与 owner 行） | `clientAuthService.cardLogin` | 并发首激不重复发放；同 owner 配额校验串行化 |
| 创建应用「配额校验 + 插入」同一事务 | `routes/admin.js` `POST /apps` | `COUNT ... FOR UPDATE` 锁 owner 区间，消除并发超限 |
| 管理会话以 SHA-256 摘要存储 | `adminSessionService` / `middleware/auth` | 服务端校验撤销、设备及到期状态 |
| 所有写接口字段白名单更新 | 各 service | 防 SQL 列注入与越权改字段 |
| 非超管资源按 `owner_id` 隔离 | 路由层 `ensureOwner` + 查询注入过滤 | 多管理员运营、归属清晰 |
| 删除管理员先转移名下资源 | `adminService.remove` | 避免 owner 悬空导致资源不可见、配额校验跳过 |
| 配额计算统一 `Number()` 转换 | 所有 `SUM/COALESCE` 消费点 | mysql2 对 DECIMAL 返回字符串，`2 + '0'` 会拼成 `'20'` |
| 业务日志与安全审计分离 | `logService` / `securityJournal` | 敏感操作在执行前同步记录审计，结果写入异常触发告警 |
| 公开接口白名单字段 + 仅启用应用 | `appService.getPublicList/Detail` | 不回 `SELECT *`，付费软件信息最小暴露 |
| 限流与验证码落 MySQL（带前缀隔离） | `utils/rateLimitStore` / `captchaService` | 多实例共享状态，计数不可用时返回可重试的 503 |
| Webhook 失败重试用 `FOR UPDATE ... SKIP LOCKED` 认领 | `webhookService.processRetries` | 提交业务时持久化，租约到期可重投，接收方按 `event_id` 去重 |
| 到期邮件提醒按 `expiry_reminded_at` 原子认领 | `expiryReminderService` | 多实例同时扫描也不重复发送；发送失败回退标记下轮重试 |

## 版本管理口径

`app_versions` 是版本事实来源：增/改/删后由 `syncAppVersion` 将「最新的启用版本」回写 `apps.version / version_name / force_update`。卡密登录的强制更新校验与 `/version` 接口继续读 `apps.*`，零额外查询。

## 部署形态

Express 同源托管 `client/dist` 与三类 API。反向代理需转发前端、`/api` 和根路径客户端接口，单独限制监控入口。容器化一键部署见 [docker-compose.yml](docker-compose.yml) 与 [docs/deployment.md](docs/deployment.md)。
