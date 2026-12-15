# 软件商业授权落地路线

目标：让软件发行商完成“创建应用 → 配置销售方案 → 发卡 → 激活与设备绑定 → 心跳校验 → 到期续费 → 封禁与审计”。以真实客户端结果和数据库记录验收，不以页面数量或接口数量判断完成。

## 当前版本的发布验证

- 手动发货按订单和交付来源关联卡密。订单、库存和卡密在同一个事务提交。商业套件同时检查正常发货、重复发货和中途失败的回滚。
- 升级验收会从 Git 标签 `v1.2.0` 建立真实旧库，验证旧卡、旧会话、期限和未激活卡。请保留原 `CARD_PEPPER` 与数据库备份。若旧版本已经清除某一行的明文且没有可用密文，需根据迁移提示的记录 ID 从备份找回原值。升级旧版前请核查历史初始化的管理员账号及其密码。
- 超管继续管理全局设置。普通账号每个请求均按当前角色和资源归属授权。升级时，原先未分配角色且没有角色变更记录的普通管理员获得“发行商”角色，已有角色继续生效。清空角色后，旧会话的下一个业务请求即执行新的权限。查看卡密和显示完整卡号分别需要 `card:view` 与 `card:export`。
- 管理员自己的设备列表使用 `GET /api/admin/sessions/me`，撤销设备使用 `DELETE /api/admin/sessions/me/:id`，退出其他设备使用 `DELETE /api/admin/sessions/me/all`。卡密会话的踢下线路径继续使用 `DELETE /api/admin/sessions/:id`。
- 发布标签需通过 CI 中的商业验收、旧库升级、浏览器和备份恢复检查。部署团队仍需用实际域名、密钥托管方式、业务规模和恢复目标验收生产环境。

## 交付范围

| 范围 | 已有实现 | 验收入口 |
| --- | --- | --- |
| 升级和恢复 | 兼容旧九表结构，统一设备排序规则，校验卡密存储密钥，就绪与进程存活分开检查，备份失败标记及加密异地副本工具 | `test-nine-table.js`、`test-v120-migration.js`、[恢复指南](deployment.md) |
| 权益和并发 | 订单保存价格、期限、换绑及续费策略，保留库存与激活额度，批量发卡和续费带幂等编号，事务内写入关键事件 | `test-integrity.js`、`test-outbox.js` |
| 管理安全 | 生产强制 MFA、一次性恢复码、Cookie 会话、3 分钟敏感操作复核、角色与资源归属校验、独立审计链 | `test-mfa.js`、`test-resilience.js`、`server/scripts/verify-audit.js` |
| 客户端和可用性 | 强制版本校验、共享出口与单会话分别限流、数据库短时中断后可恢复、多语言 SDK 契约、监控规则 | `test-sdk.js`、`test-resilience.js`、[告警规则](prometheus-alerts.yml) |
| 销售与售后 | 商品开关、访客下单查询、人工收款登记、交付、补发、续费、整单退款登记、对账与售后 | `test-commerce.js`、`test-store-ui.js`、[操作指南](manual-commerce.md) |

仅销售单设备在线限时方案。旧卡的 `CARD_OFFLINE_HOURS` 默认为 0，兼容窗口最多 24 小时。带销售快照的新卡不会签发该离线凭证。已签发的离线凭证在联网或过期前可能继续有效。

## 可重复验收

在仓库根目录执行以下检查。准备 Node.js 24、隔离的原生 MySQL 实例和一次性测试账号。账号需要在该测试实例内创建、变更和删除临时库的权限。不要使用指向业务库的端口转发。预先通过安全环境设置 `E2E_MYSQL_PORT`、`E2E_MYSQL_USER`、`E2E_MYSQL_PASSWORD`，无需修改项目的 `.env`。

```sh
npm ci --prefix server
npm ci --prefix client
npm ci --prefix e2e-test
npm --prefix server test
npm --prefix server run lint
npm --prefix client test
npm --prefix client run build
npm --prefix e2e-test run test:local
```

`test:local` 固定连接 `127.0.0.1`，每个套件创建独立随机库和测试密钥，完成后删除该次创建的库。默认覆盖真实数据库、HTTP、故障注入和 Node.js SDK。完整验收还需本地存在 Git 标签 `v1.2.0`、Playwright Chromium、Go、JDK 11 以上、.NET SDK、Python 3 和 `requests`。CI 使用相同的分组和一次性 MySQL 8.0 实例。

```sh
(cd e2e-test && npx playwright install chromium)
E2E_LEGACY_SCHEMA=1 E2E_COMMERCIAL_UI=1 E2E_FULL_FLOW=1 E2E_SDK=1 npm --prefix e2e-test run test:local
```

持续心跳可加 `E2E_LOAD_SECONDS=1800`。`test-resilience.js` 启动真实生产模式入口和回环数据库代理，执行强制版本更新、同出口登录、短暂断库、恢复及限流隔离检查。持续模式建立 160 个会话，8 个并发登录，每 0.5 秒发一组 12 个心跳。这个场景仅刻画该测试环境的请求负载。业务峰值、实际网络、TLS 和多实例容量需要在目标环境独立验收。

## 2026 年 12 月 15 日隔离验收

在本机 Node.js 26.13、原生 MySQL 26.10 和回环 HTTP 上使用合成数据。持续测试执行的是第四阶段的登录、心跳和限流实现。后续销售、后台权限与审计变更另跑完整回归。

| 检查 | 观测结果 |
| --- | --- |
| 同出口登录 | 160 张新卡，8 并发，全部通过。P95 为 13.1 ms，P99 为 19.7 ms |
| 持续心跳 | 30 分钟每秒 24 次，加每个会话第一次心跳，共 43,360 次成功。P95 为 16.2 ms，P99 为 24.0 ms，单次最大 264.2 ms |
| 断库与限流 | 断库时 `/live` 为 200，`/health` 和业务心跳为 503。恢复后同一会话继续可用。单个会话达到 429 后其他会话继续可用 |
| 迁移和恢复 | 用旧九表定义加 13 张合成卡、历史标签及新库分别升级，检查重启幂等和错误密钥拒绝。模拟转储失败并恢复到本机另一库，验证加密仓库、备份字节、原密钥、登录与心跳 |
| 交易并发 | 争抢最后一个名额、取消与交付同时发生、重复退款和发货均只允许一次生效。第 51 张模拟插入失败时整批回滚。重复提交同一笔 7 天续期并并发另一笔 14 天续期，最终只延长 21 天 |
| 后台和交易界面 | Chromium 验证动态码绑定、恢复码页面、Cookie 会话、密码复核、买家凭据下载与查询、交付、补发、工单、退款和对账导出。模拟审计不可写时无法获得复核权限 |

持续测试使用同一台机器上的客户端、应用和数据库，未接入真实用户或支付系统。异地副本脚本使用本地隔离的加密仓库演练。相关结果不能推算线上峰值、服务可用率或实际异地恢复时间。

## 存量数据库升级注意

升级前备份数据库，并使用副本演练。迁移013会给每个卡密添加唯一授权约束；遇到历史重复数据会停止，需按真实业务记录人工核对，不能直接删除以绕过约束。在已有对应表的升级副本中先检查以下数据。

```sql
SELECT card_id, COUNT(*) AS count FROM licenses
WHERE card_id IS NOT NULL GROUP BY card_id HAVING COUNT(*) > 1;
SELECT license_id, device_id, COUNT(*) AS count FROM license_device_bindings
WHERE unbound_at IS NULL GROUP BY license_id, device_id HAVING COUNT(*) > 1;
```

新库导入基线后执行启动迁移。存量库直接通过启动迁移升级，不要重新导入 schema。数据库DDL可能已经部分生效，排除冲突后可重新执行迁移。旧卡密与已有授权的应用、设备信息不一致时客户端会拒绝授权，需要人工核查，不能自动放行。

## 正式接单前的环境检查

1. 核对域名、代理、实际进程、`APP_REVISION`、目标库、生产模式及密钥来源。在副本演练迁移并核对存量卡的首激、复登、设备和期限。按[部署指南](deployment.md)保留可回退的整套备份。
2. 验证生产 HTTPS、管理员 MFA 和恢复、管理网段、代理层数、角色分工、告警收件人和审计锚点。检查异地副本可以在另一台主机用原密钥恢复。记录可接受的数据丢失时长、实际恢复时间和责任人。
3. 结合真实客户数和心跳周期，在隔离预发布环境做峰值压测、长时间运行和故障演练。确认监控告警能到达值班人。检查会话恢复、429 比例、登录和心跳的延迟分位数、数据库队列、积压回补及下游去重。
4. 明确收款核验、退款审批、客户支持、隐私告知与数据保留规则。选用人工收支流程时，先演练补发、撤销、对账差异和凭据遗失处理。此版本无支付渠道和自动资金操作。

## 后台续费接口

`POST /api/admin/cards/:id/renew` 需要 `card:update` 权限。使用通过身份复核的管理员会话。

```json
{
  "duration_days": 30,
  "request_id": "a-client-generated-unique-request-id",
  "remark": "人工办理续费"
}
```

`duration_days` 为1到3650的整数；同一笔操作重试必须保留同一个 `request_id` 和内容。结果返回 `previous_expires_at`、`expires_at` 和 `replayed`。这是授权时长操作，不会自动收款。


## 后台设备操作接口

需要有权限的资源所属管理员或超级管理员会话。

- `POST /api/admin/cards/:id/rebind`：`{"old_device_id":"原设备","new_device_id":"新设备"}`。
- `POST /api/admin/cards/:id/unbind`：`{"old_device_id":"原设备"}`。
- `GET /api/admin/cards/:id/device-history`：读取换绑历史。

操作要求卡密和授权均有效。旧设备必须匹配当前绑定，重复或过时请求会拒绝。在线令牌立即失效；已签发离线凭证仍受原离线窗口限制。按购买快照执行单设备限制、换绑次数和续费开关。手工发卡与旧卡沿用原有策略。
