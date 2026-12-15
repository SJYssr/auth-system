# 开发指南

## 环境要求

- Node.js 24 LTS（内置 fetch，e2e 测试依赖）
- MySQL ≥ 8.0（或直接用仓库提供的 docker-compose 起测试库）
- Docker（可选，用于一键环境与集成验证）

## 本地启动

```bash
# 方式一，在仓库根目录配置隔离开发库
cp server/.env.example server/.env
# 在两个终端分别运行后端与前端
npm ci --prefix server && npm run dev --prefix server
npm ci --prefix client && npm run dev --prefix client

# 方式二：全套 Docker（含数据库，schema 自动导入）
cp .env.docker.example .env
# 填写数据库密码、初始管理员、CARD_PEPPER 和 LICENSE_SIGNING_KEY。
docker compose up -d --build
```

新库先导入 `server/schema.sql` 基线，完整结构由版本迁移补齐。首次管理员使用 `INITIAL_ADMIN_*` 环境变量创建，没有默认管理员。启动自动运行 `server/migrations/` 中未应用的迁移，升级前先备份。

## 测试体系

全部套件均纳入 CI（`.github/workflows/ci.yml`）：

| 文件 | 覆盖 |
|---|---|
| `e2e-test/test-card-flow.js` | 卡密全链路 68 断言：首激→复登→异设备 -1011→登出→机器码绑定 -1010→到期查询→会话/踢下线→Webhook 投递与 HMAC 验签→配额 -1012→归属隔离→文档读写→公开字段白名单→产品分类→配额校验→日志清理→删管理员资源转移 |
| `e2e-test/test-api.js` | 公开 API、鉴权拦截、404、限流窗口、公开分类等 19 断言 |
| `e2e-test/test-public.js` 等 | Playwright UI 冒烟 4 套件（CI 的 ui-smoke job 自动运行；本地运行需先 `npx playwright install chromium`） |

建议先用[原生 MySQL 验收入口](commercial-readiness.md#可重复验收)建立自动回收的随机库。单独运行下面的旧版冒烟脚本时，先准备已完成迁移和测试种子导入的本机临时库，并在独立进程启动连接到该库的本地测试服务。

测试脚本只使用显式提供的 `DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`。本机库名必须为 `auth_system_acceptance_` 加一个随机十六进制后缀。账号种子和卡密回归的 SQL 会话、日期转换均使用 `+08:00`，与应用一致。UTC 主机也无需修改系统时区或数据库全局时区。

```bash
cd e2e-test
npm ci
# 在当前终端提前设置以上五个临时库变量
export E2E_BASE=http://127.0.0.1:3100
node test-card-flow.js
node admin-seed.js create
node admin-seed.js create-normal
node test-admin.js
node admin-seed.js delete
```

- 多个 UI 套件之间需重新建测试会话，见 `.github/workflows/ci.yml`。仅在一次性测试环境使用固定的测试账号。
- 客户端登录和已认证心跳使用独立配额，详见[部署指南](deployment.md)。
- `test-api.js` 需要 `e2e-test/seed-api-test.sql` 预置数据（CI 中自动执行）。

CI（GitHub Actions，`.github/workflows/ci.yml`）：每次 push/PR 自动起 MySQL 8 服务容器、导 schema、构建前端、启动后端并运行两个 API 套件与四个 UI 冒烟套件。

## 目录结构

见根目录 [README](../README.md#项目结构)。补充约定：

- `server/src/routes/` 只做参数收集、归属校验（`ensureOwner`/`getOwnApp`）、响应与审计日志；业务规则一律下沉到 `services/`。
- 新增结构变更放入 `server/migrations` 并验证首次执行、失败重试和重启。保留已发布的基线和迁移，存量库勿重导 `schema.sql`。
- 涉及 `SUM`/`COALESCE` 查询结果的算术，必须 `Number()` 转换后再相加（mysql2 对 DECIMAL 返回字符串）。

## 代码约定（重要不变量）

改动以下区域时请保持这些不变量，均有测试锁定：

1. **配额计算**：有效额度 = 基础 + 有效期内套餐增量，类型必须是数字。
2. **卡密首激**：事务 + 行锁（卡行与 owner 行 `FOR UPDATE`），错误路径只 throw，统一 rollback/release。
3. **Token**：入库只存 SHA-256 哈希；所有校验点先哈希再查库。
4. **写接口**：更新走字段白名单；公开接口走字段白名单且仅返回启用应用。
5. **审计日志**：后台写操作及敏感读取先写 `security_journal`，无法记录时停止操作。辅助业务日志使用 `logs` 并脱敏。
6. **资源归属**：非超管只能访问 `owner_id` 等于自己的资源；删除管理员先转移名下资源。

## 新增接口 Checklist

- [ ] 路由挂在正确的 API 面（root / public / admin）并应用对应认证与限流
- [ ] 入参校验（必填、类型、范围），业务错误用可读消息抛出并在路由 catch 白名单透出
- [ ] 敏感操作纳入身份复核和安全审计，辅助日志不记录凭据
- [ ] 涉及归属的资源过 `ensureOwner`；列表查询为非超管注入 `owner_id` 过滤
- [ ] 为核心链路补充 `test-card-flow.js` 或 `test-api.js` 断言

## 卡密会话回归约定

`/heartbeat` 与 `/expiry` 均要求应用和卡密启用、Token 匹配且会话未过期；应用停用返回 `-1007`、卡密停用返回 `-1006`、会话失效返回 `-1002`、卡密到期返回 `-1005`。`/logout` 仅清除请求 Token 对应的当前会话，旧 Token 不得清除并发重新登录产生的新会话。

`server/test/card-session.test.js` 覆盖会话状态及读写间 Token 轮换；`e2e-test/test-card-flow.js` 使用实际 MySQL 和 HTTP 验证停用、到期、Token 轮换与恢复链路。心跳失败后的诊断读取不得追加仅按卡密 ID 的无条件续期写入。

## 商业授权验收

独立数据库、事务回滚、跨管理员隔离、离线凭证和后台续费的验收方法见 [商业授权落地路线](commercial-readiness.md)。`npm --prefix e2e-test run test:commercial` 自动创建并删除专用 MySQL 容器；`E2E_COMMERCIAL_UI=1` 同时覆盖续费、设备操作与刷新持久化；`E2E_LEGACY_SCHEMA=1` 验证历史数据迁移；`E2E_FULL_FLOW=1` 启动完整服务执行65项原有业务回归。


## 卡密授权生命周期约定

涉及激活、续费、编辑、删除、换绑和解绑的事务依次锁卡密行、授权行，再处理设备和绑定。不要在只更新 `licenses` 或 `cards` 后另开事务补另一张表。已激活卡编辑设备必须通过 `licenseService.changeCardDevice`，同时清除旧会话并记录历史。显式解绑后仅允许在下一次登录事务内重新绑定。

登录、心跳、到期查询和在线会话列表应共同执行应用/卡密启用、授权 active、卡密与授权期限、当前设备绑定及黑名单检查。不得在失效诊断后恢复令牌。续费在卡行锁下以请求编号保证幂等，期限写入卡密和授权；暂停或封禁不能通过续费绕过。离线凭证的撤销延迟由离线窗口约束。

迁移013保留存量卡密的实际期限和明确解绑状态。历史重复授权或重复有效设备绑定须先在数据库副本中核对；迁移不会自动丢弃这些数据。
