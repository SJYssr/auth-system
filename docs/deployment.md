# 生产部署与升级

## 方式一：Docker 一键部署（推荐）

```bash
git clone --depth 1 https://github.com/SJYssr/auth-system.git
cd auth-system
cp .env.docker.example .env   # 配置数据库密码、INITIAL_ADMIN_*、CARD_PEPPER、LICENSE_SIGNING_KEY
docker compose up -d --build

curl --fail http://localhost:3000/health   # {"status":"ok"} 即就绪
```

首次启动时，MySQL 官方镜像创建 `DB_NAME` 指定的空库，初始化脚本将 `server/schema.sql` 导入该库（建库、建表、错误码字典、API 文档种子数据）。初始管理员由 `INITIAL_ADMIN_USERNAME` / `INITIAL_ADMIN_PASSWORD` 创建，没有默认密码。数据持久化在名为 `auth-system_db-data` 的 Docker 卷中。

| 服务 | 说明 |
|---|---|
| `app` | Node.js 后端 + 同源托管的前端构建产物，默认监听宿主机 `127.0.0.1:${PORT:-3000}`，供本机反代访问 |
| `db` | MySQL 8.0，仅绑定宿主机 `127.0.0.1:33061`（供本地测试直连，生产可删除该映射） |
| `backup` | MySQL 8 客户端，每日备份到独立的 `backup-data` 卷 |

容器自带 `HEALTHCHECK`（`/health`），`docker compose ps` 可见 healthy 状态。

## 方式二：源码部署

使用 systemd、已有 MySQL 和独立站点时，参见[原生主机部署与回退](systemd-deployment.md)。该方案将数据库升级权限与在线服务分开。

环境要求：Node.js 24 LTS、MySQL ≥ 8.0。

```bash
# 1. 仅空库导入基线，已有旧库从备份副本演练启动迁移
#    --default-character-set 必须指定：客户端默认 latin1 时中文会被双重编码入库
mysql -h <DB_HOST> -u <DB_USER> -p --default-character-set=utf8mb4 < server/schema.sql

# 2. 从仓库根目录配置后端并构建前端
cp server/.env.example server/.env
# 填写真实数据库配置、初始管理员、密钥和后台来源
npm ci --prefix server
npm ci --prefix client
npm run build --prefix client

# 3. 生产环境强制管理员 MFA，浏览器需通过 HTTPS 登录
NODE_ENV=production npm start --prefix server
```

## 反向代理（Nginx 示例）

```nginx
server {
    listen 443 ssl;
    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    server_name your-domain.com;

    # 从内网单独采集，禁止公共入口代理本机监控地址
    location = /metrics { return 404; }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Host $http_host;
    }
}
```

应用端口和数据库端口在默认 Compose 配置中仅监听宿主机回环地址。生产域名应在反向代理上配置 HTTPS。在单层反代场景设置 `TRUST_PROXY=1`，按真实客户端 IP 限流。异机反代可通过 `APP_BIND_ADDRESS` 指定内网地址，并通过防火墙仅放行该代理访问应用端口。默认关闭公网 IP 探测。用 `CORS_ORIGINS` 和 `ADMIN_WEB_ORIGIN` 声明实际 HTTPS 来源。

管理端建议前后端同源部署。跨域时还需核对 `ADMIN_WEB_ORIGIN`、Cookie 的同站限制和 `CORS_ORIGINS`。

## 环境变量

| 变量 | 说明 |
|---|---|
| `INITIAL_ADMIN_USERNAME` / `INITIAL_ADMIN_PASSWORD` | 首次启动创建管理员，密码至少8位 |
| `CARD_PEPPER` | 卡密查询与加密的服务端密钥，需持久保存 |
| `LICENSE_SIGNING_KEY` | 生产必填，Ed25519 PKCS8 DER hex 或 PEM；密钥轮换须同步客户端可信公钥 |
| `CARD_OFFLINE_HOURS` | 0=只允许在线授权；大于0且不超过24=离线窗口小时数 |
| `DB_POOL_LIMIT` | 每进程 2 至 100 个连接，默认 20。多实例与运维连接需要单独预留 |
| `DB_MIGRATION_MODE` | 默认 `apply` 自动升级。`verify` 只检查迁移版本及卡密密钥，适用于单独迁移账号 |
| `CORS_ORIGINS` | 逗号分隔的允许来源。生产环境不预置本地开发来源，也不自动探测公网 IP |
| `TRUST_PROXY` | 信任的反代层数，默认 `false`（失败关闭）；部署在单层 OpenResty/Nginx 之后请设 `1`，否则按 IP 限流会把所有请求看成同一个内网地址 |
| `METRICS_TOKEN` | `/metrics` 的 Bearer token；未配置时仅允许回环地址访问 |
| `SETUP_TOKEN` | 首次初始化的带外口令；未配置时 `POST /api/setup` 整体关闭 |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` | SMTP 服务（三项 host/user/pass 同时配置后启用邮件功能） |
| `SMTP_FROM` / `SMTP_SECURE` | 发件人（默认 SMTP_USER）；是否隐式 TLS（默认按端口 465 判断） |
| `ADMIN_EXPIRY_REMIND_DAYS` | 管理员到期前 N 天开始邮件提醒，默认 7，每 24 小时至多一次 |

## 多实例部署说明

限流计数（`rate_limits` 表）、图形验证码（`captchas` 表）、Webhook 投递队列（`webhook_deliveries` 表）均存储在 MySQL 中，可水平扩展多个应用副本共享状态：

- 所有副本共用限流配额。存储故障返回 HTTP 503 和 `Retry-After`，恢复后可用原会话重试。
- Webhook 投递失败按 30s→1m→5m→30m→1h 自动重试（最多 6 次尝试），重试扫描用 `FOR UPDATE ... SKIP LOCKED` 认领，租约过期后可能再次投递，接收方必须按事件 ID 去重。成功记录保留 14 天。
- 到期邮件提醒同样以原子 UPDATE 认领，多副本不会重复发送。

## 升级流程

1. **备份**（见下节）。
2. `git pull` 到目标版本（版本记录见 [CHANGELOG](../CHANGELOG.md)）。
3. 确认保留 `CARD_PEPPER` / `LICENSE_SIGNING_KEY`，检查 `server/migrations/` 待执行变更。默认模式启动时自动应用未执行迁移，存量库不会重跑 schema 初始化脚本。
4. `docker compose up -d --build`（或源码部署则 `npm ci && npm run build` 后重启）。
5. 访问 `/health` 确认就绪，用管理员账号验证登录与核心流程。

> 特别注意：升级到 Token 哈希存储的版本（v1.0.0）后，所有管理员的旧会话一次性失效，需重新登录，属预期行为；升级到 v1.2.0 后，v1.1.0 时代签发的存量**卡密**明文会话同样一次性失效（哈希兼容比对已移除），客户端重新登录即可。

## 备份与恢复

Compose 的 `backup` 服务在应用首次健康后立即生成全库快照，此后每 24 小时执行一次。备份保存在独立命名卷 `backup-data` 的 `/backups`。转储成功、gzip 完整性检查通过后才会发布文件和清理过期快照。默认保留 7 天，可设置 `BACKUP_RETENTION_DAYS`。失败后 5 分钟重试，健康检查报告最近失败或超过 26 小时没有成功快照。请将备份服务的健康状态接入告警。

升级前手动创建并导出一份新的快照。下列操作在项目目录执行，目标为当前目录。

```bash
archive=$(docker compose exec -T backup bash /usr/local/bin/mysql-backup.sh once)
docker compose cp "backup:$archive" .
gzip -t "./${archive##*/}"
```

命名卷与主库位于同一宿主机。将快照加密复制到独立存储并定期核验。通过密钥管理系统另存同一部署的 `CARD_PEPPER` 与 `LICENSE_SIGNING_KEY`。恢复时，先在隔离 MySQL 8 实例创建空库，再使用有权写入该库的账号导入。下列示例要求 `restore` 为已配置的 mysql login-path，指向隔离实例，并已创建空库 `auth_restore`。

```bash
set -o pipefail
gzip -dc "./${archive##*/}" | mysql --login-path=restore --default-character-set=utf8mb4 auth_restore
```

在隔离应用配置中指向恢复库并注入历史密钥，核对已发货订单的金额、库存、卡密和设备绑定，再验证存量卡登录、到期及撤销状态。确认业务校验通过后，由运维切换连接。可执行仓库中的完整恢复演练，脚本会创建并清理独立 Compose 项目和第二个 MySQL 实例。

```bash
bash e2e-test/test-backup-restore.sh
```

源码部署可安装与服务端匹配的 MySQL 8 客户端和 Bash，设置 `BACKUP_ENABLED=true`、持久的 `BACKUP_PATH` 及保留天数，再由单个应用实例调度同一备份脚本。容量、备份周期与异地复制频率决定实际可恢复的数据范围，应基于业务量测量恢复耗时。

## 数据乱码的预防与修复

**现象**：页面上的中文数据（站点名、错误码、公告、应用名等）显示为 `åº"ç"¨...` 样式的乱码，但界面按钮、菜单等静态文字正常。

**根因**：mysql 客户端默认字符集为 latin1（常见于官方容器内、locale 为 C 的环境）。以该客户端导入 UTF-8 的 SQL 文件时，服务端把 UTF-8 字节按 latin1 解读后再转为 utf8mb4 存储，形成双重编码。

**预防**：schema.sql 已在文件开头内置 `SET NAMES utf8mb4;`（v1.0.0 之后），任何导入方式都会强制本会话使用 utf8mb4。手动执行含中文的 SQL 时仍建议显式携带参数：

```bash
mysql --default-character-set=utf8mb4 -h <DB_HOST> -u <DB_USER> -p < xxx.sql
# 容器内执行含中文的语句时同样需要：
docker exec -i <容器名> mysql --default-character-set=utf8mb4 -u... -p... auth-system -e "..."
```

**修复**：先确认是否双重编码（乱码行的 HEX 应为 `C3A5`/`C3A7` 等开头，而正常中文是 `E5`/`E4` 开头）：

```sql
SELECT site_name, HEX(SUBSTRING(site_name, 1, 4)) FROM datas;
```

- 刚导入种子数据的库（无业务数据）：直接重建最干净——`docker compose down -v && up -d`（或 `DROP DATABASE` 后用修复后的 schema 重新导入）。
- 含业务数据且确认相关行为双重编码时，逐列修复（模板，把表名/列名替换为实际值）：

```sql
UPDATE datas SET
  site_name     = CONVERT(BINARY CONVERT(site_name     USING latin1) USING utf8mb4),
  site_title    = CONVERT(BINARY CONVERT(site_title    USING latin1) USING utf8mb4),
  description   = CONVERT(BINARY CONVERT(description   USING latin1) USING utf8mb4),
  copyright     = CONVERT(BINARY CONVERT(copyright     USING latin1) USING utf8mb4)
WHERE id = 1;
```

⚠ 注意：`CONVERT(... USING latin1)` 对「本来正常」的中文行会报错或产生 `?`——修复前务必先用 SELECT 确认目标行确实是乱码，并提前备份（`mysqldump`）。修复后通过应用页面复核。

## 常见问题排查

| 现象 | 排查方向 |
|---|---|
| 前端能打开但接口报跨域 | 把前端域名加入 `CORS_ORIGINS`；同源部署则检查反代是否改写了 Host |
| 登录提示尝试过于频繁 | `/api/public/login` 有 5 次/分钟/IP 限流；检查是否多出口共用 IP |
| 卡密登录返回 `-1009` 且频繁出现 | 根据 HTTP 429、503 和业务响应分别核对登录预算和数据库状态，参见流量保护章节 |
| 时间显示差 8 小时 | 连接池固定 `timezone: '+08:00'`，数据库服务器时区需一致 |
| 容器 unhealthy | `docker compose logs app` 查看启动日志；多为数据库凭据或网络不通 |

## 存量库预检和恢复

发布时把构建提交号写入 APP_REVISION，按域名、反向代理、监听进程、数据库和迁移版本逐项核对。GET /live 只验证进程，GET /health 会解密数据库中的密钥校验记录，返回所配置的 revision。建议仅在管理网络采集业务状态。显式配置 CORS_ORIGINS，公网 IP 探测默认关闭。

升级前先在隔离环境还原备份并停旧版写入。000 为老九表安装补齐分类、文档、验证码、限流、Webhook 和到期提醒，012b 在 013 前按实际授权设备字段对齐排序规则。超过 128 字符的历史已绑定设备需要人工处理。已完成 016 的安装先验证既有密文，然后建立 021 的独立随机挑战。以后每次启动校验，不匹配时不接受业务请求。升级到生产前保留至少 32 字符的原 CARD_PEPPER 及原签名私钥。旧密钥过短时须先在副本完成密钥迁移验证，禁止直接换值或删除校验记录。DDL 会隐式提交，版本回退需同时恢复升级前数据库及配套密钥。

## 加密异地副本

在能只读访问快照目录的备份机安装 restic，提前初始化独立的异地仓库。配置 BACKUP_PATH、RESTIC_REPOSITORY、RESTIC_PASSWORD_FILE 和 BACKUP_SOURCE_ID（该部署特有的固定名称）。密码文件应仅允许备份账号读取，另行保管恢复用的密钥，生产账号宜仅有追加权限。备份脚本不会初始化或清理异地仓库。

```bash
bash server/scripts/offsite-backup.sh upload
bash server/scripts/offsite-backup.sh check
bash server/scripts/offsite-backup.sh restore /secure/restore.sql.gz
```

每次本地备份成功后让备份机执行 upload，校验写入数据与本地文件完全一致。接入进程退出码告警，定期执行 check 及异机 restore。恢复命令只生成新文件。先导入隔离实例，使用匹配密钥验证订单、库存、登录和心跳，再考虑切换。记录最后成功业务时间和实际恢复用时，与约定的 RPO / RTO 对比。参考 [restic 备份说明](https://restic.readthedocs.io/en/stable/040_backup.html)。

## 管理员登录和审计升级

- 升级前先保留可验证的加密备份。迁移 024 后，生产模式要求所有管理员重新登录。建议首次绑定期间仅开放受控管理网络，先为两名有权限的管理员分别绑定身份验证器。保持服务器时钟同步。绑定后离线保存 8 个一次性恢复码，页面只显示一次。开发环境可设置 `ADMIN_MFA_REQUIRED=true` 验证同一流程。
- 生产使用 HTTPS，同域转发页面和 `/api`，将 `Host` 传给服务端，必要时明确指定 `ADMIN_WEB_ORIGIN=https://授权域名`。限制反代后的服务端口只能由反代访问。仅信任真实上游对应的 `TRUST_PROXY`，可配置 `ADMIN_NETWORKS` 为逗号分隔的管理网段，限制登录、动态验证及后台接口。不要对公网信任任意转发头。
- 浏览器发送 `X-Session-Mode: cookie`，由服务端设置 HttpOnly、SameSite=Strict、生产 Secure 的 `/api` Cookie。前后端请同时更新。脚本可使用 Bearer 流程。密码和图形验证码通过后如收到 `mfa_required`，以相同 IP 和 User-Agent 将 `challenge`、字符串 `code` 发到 `POST /api/public/mfa`，挑战有效 5 分钟，最多 5 次。首次绑定依据返回的 `uri` 或 `secret` 配置验证器。普通登录使用 [RFC 6238](https://datatracker.ietf.org/doc/html/rfc6238) 六位动态码。恢复码会撤销现有会话并进入重新绑定，成功后替换全部旧码。验证器和恢复码都遗失时，保留审计记录，由有权限的操作员在线下核验身份后走受控恢复流程，勿直接开放绕过验证的入口。参阅 [OWASP 多因素认证建议](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html)。
- 执行写操作和查看完整卡号时，收到 HTTP 428 与 `STEP_UP`，将本人的密码提交到 `POST /api/admin/step-up` 后重试原请求。复核仅对当前会话有效，3 分钟后过期。完整卡号还需要 `card:export` 及显式 `reveal=1`。敏感操作前写入独立签名审计表，普通日志清理不影响该表。审计服务不可用时拒绝执行，结果写入异常会记录告警。设置 SMTP 及 `SECURITY_ALERT_EMAIL` 接收新登录地址、验证异常和审计故障通知。
- 首次启用前可单独生成 `AUDIT_KEY`（至少 32 字符），留空时从 `CARD_PEPPER` 分域计算。必须单独托管并备份这些密钥。已有数据时不可直接更改。使用 `node server/scripts/verify-audit.js` 校验链，定期将输出的 `checkpoint` 保存在库外只追加介质，下次设置 `AUDIT_ANCHOR` 为上一次保存的值再校验。缺少独立锚点时无法识别整库回退。生产应将结构化安全日志外送到独立日志平台，并为校验非零退出配置告警。

## 流量保护、告警与交付通知

- 客户端每分钟登录上限为同一出口 240 次，同一出口和应用的单卡 15 次、设备 45 次。另有每出口 40 次失败预算，成功和要求升级的请求在完成时退还预算，处理中的登录暂占预算。心跳独立限制为同一出口 6,000 次、单会话 20 次。计数使用 MySQL，卡号和令牌只参与带密钥摘要。计数失败返回 503，达到上限返回 429，客户端尊重 `Retry-After`。出口规模不同的场所先做容量验收。
- 采集受限的 `/metrics`。建议使用独立的 `METRICS_TOKEN`、TLS 和监控网段限制。将 [告警示例](./prometheus-alerts.yml) 加入 Prometheus 的规则文件，采集任务名设为 `auth-system`。P95 / P99 是每实例每路由最近 1,000 次请求的样本分位数。阈值为试运行起点，应结合业务峰值调整，接入实际通知并演练。进程存活使用 `/live`，流量就绪使用 `/health`，后者依赖数据库。
- 本机容量验证使用 `e2e-test/test-resilience.js`，只允许回环地址上已导入 schema 的独立临时库。设置 `E2E_LOAD_SECONDS=1800` 会创建 160 张测试卡，先登录并心跳，再按每 0.5 秒 12 个并发请求执行。结束时只断开测试子进程的数据库代理，验证健康状态和原会话恢复。通过 `npm --prefix e2e-test run test:local` 运行时由测试脚本自动回收数据库。该配置不代表实际生产峰值。
- 激活、停用、启用、删除与对应的 Webhook 待投记录在同一事务内完成。首次投递在提交后开始，中断后 60 秒租约到期可再投递。接收方先按原始请求体验证签名，再按 `event_id` 去重。相同事件可能多次到达，重试沿用相同正文。成功记录保留 14 天，失败项需处理并补投。在删除 Webhook 前先核对积压，删除会级联移除其投递记录。
