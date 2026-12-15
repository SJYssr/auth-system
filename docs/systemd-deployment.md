# 原生主机部署与回退

适用于 Linux x86_64、Node.js 24、systemd、单层反向代理和现有 MySQL。逐表授权方案要求 MySQL 8.0.22 或以上版本。收款流水使用共享读锁，退款和核对争用的订单仍持有写锁。参见 [MySQL 锁定读权限](https://dev.mysql.com/doc/refman/8.0/en/innodb-locking-reads.html)。

## 1. 先确认对象

- 从域名、反代上游、监听端口和进程工作目录反查实际版本。核对 `SELECT DATABASE(), @@server_uuid, VERSION()`，不要直接复用个人开发目录的 `.env`。
- 记录旧库的表、应用、管理员、订单、卡密与设备绑定数量。确认没有新写入，或安排停写窗口，再制作一致性转储和加密快照。使用 `--single-transaction --no-tablespaces --set-gtid-purged=OFF --default-character-set=utf8mb4`，转储单个库，不带 `--databases`。检查文件中没有切库或建库语句。
- 把快照恢复到新建的隔离库。旧库保持原样。生产已有加密数据时必须使用对应的 `CARD_PEPPER` 和历史签名、审计密钥。错误密钥不能靠重新生成来修复。保留原应用构建和独立的密钥恢复副本。
- 先用隔离库执行以下流程。比对原卡解密值、摘要、到期时间、设备、管理员状态和归属。测试账号、订单和故障注入只能放在隔离库。切换前用确认没有变化的快照重新建立正式库。

## 2. 构建和放置版本

在构建机的干净提交上运行 `bash deploy/build-release.sh /path/to/new-release.tgz`。脚本从 Git 读取 HEAD，按锁文件安装运行依赖、构建同源前端并输出提交号与 SHA-256。目标机校验摘要后解压到新的 `/opt/auth-system/releases/<完整提交号>`。该目录由 root 持有，服务账号只读，文件 `revision.env` 必须与提交一致。不要把本地配置、密钥、转储或测试缓存打进发布包。

创建无登录权限的系统账号 `authsystem`。用 root 持有的 `/etc/auth-system` 目录（0700）和以下独立文件（0600）供 systemd 加载。

| 文件 | 内容 |
| --- | --- |
| `runtime.env` | 从 [runtime.env.example](../deploy/runtime.env.example) 生成，修改域名、监听端口与连接池上限 |
| `database.env` | `DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`，仅使用运行账号 |
| `secrets.env` | `CARD_PEPPER`、Ed25519 的 `LICENSE_SIGNING_KEY`、`AUDIT_KEY`、`CAPTCHA_SECRET` 和 `METRICS_TOKEN` |
| 临时迁移环境文件 | 只用于目标库升级。运行进程不加载，验收后撤销账号权限并清理临时文件 |

旧版明文库首次加密时，为各对称密钥分别生成至少 32 个随机字节，使用十六进制保存。Ed25519 私钥使用 PKCS8 DER 十六进制。迁移已有管理员的库时不设置初始密码或 `SETUP_TOKEN`。空库需先导入剥离独立建库与切库段的 `server/schema.sql`，并按[部署说明](deployment.md)初始化首个管理员。

## 3. 迁移和逐表授权

下文用 `auth_system_target` 表示新库，`REVISION` 为完整的 Git 提交号。迁移账号仅对新的目标库有升级权限。命令行显式指定与环境文件相同的库名。用下列命令检查版本和卡密密钥。

```bash
cd "/opt/auth-system/releases/${REVISION:?}/server"
NODE_ENV=production node --env-file=/run/auth-migration.env --env-file=/etc/auth-system/secrets.env scripts/migrate.js auth_system_target
```

在数据库端创建仅能从实际应用主机登录的空权限账号。不要向应用开放任意来源的连接。以下示例用已有的 MySQL 运维登录配置生成授权清单，所有占位值都需替换。清单只授予权限，不会撤销历史授权或继承角色。

```bash
umask 077
cd "/opt/auth-system/releases/${REVISION:?}"
{
  echo "SET @app_user='authapp', @app_host='127.0.0.1';"
  cat deploy/runtime-grants.sql
} | mysql --login-path=ops -NB --raw --database=auth_system_target > /run/auth-grants.sql
```

逐表核对清单和目标库后，执行 `mysql --login-path=ops < /run/auth-grants.sql`。新增表后需要重新生成并复核。运行账号对迁移表和密钥校验表只有读取权限，对审计、收支和对账流水只有查询与追加权限。用 `SHOW GRANTS` 排除更宽权限，再以运行账号执行 `node --env-file=/etc/auth-system/database.env --env-file=/etc/auth-system/secrets.env server/scripts/migrate.js auth_system_target --verify`。

常驻服务使用 `DB_MIGRATION_MODE=verify`。代码和迁移表不匹配、迁移目录为空或密钥错误都会阻止监听。新旧版本迁移集合不一致时，旧代码不能直接连接升级后的库。

## 4. 启动和 HTTPS

1. 让 `/opt/auth-system/current` 指向已验证的版本目录。用同一文件系统上的临时软链接加 `mv -T` 原子切换。安装 [auth-system.service](../deploy/systemd/auth-system.service) 到 `/etc/systemd/system/`，执行 `systemctl daemon-reload`。首次用 `systemctl enable --now auth-system`，升级时执行 `systemctl restart auth-system`。启动检查验证数据库和完整提交号。核对监听地址仅为回环接口。
2. [站点模板](../deploy/auth-system.nginx.conf) 适用于主机网络中的 1Panel OpenResty。模板中所有 `auth.example.com`、代理端口和挂载路径都需与实际环境一致。入口覆盖客户端提交的转发头，禁止外网读取指标和初始化接口。其他反代布局请单独适配。
3. 使用独立证书时，先在 80 端口只提供 HTTP-01 校验目录。模板对应宿主机 `/opt/1panel/www/sites/auth-system/index`。证书签发使用独立 Certbot 配置目录 `/etc/auth-system/acme`、工作目录 `/var/lib/auth-system-acme`、日志目录 `/var/log/auth-system-acme` 和 `--no-directory-hooks`。证书名称与域名一致，使用已有授权的 ACME 账号。
4. 部署站点配置到 `/opt/1panel/www/conf.d/zz-auth-system.conf`，先保留原配置。将 `ADMIN_WEB_ORIGIN` 设为目标 HTTPS 来源，执行 `bash deploy/sync-certificate.sh`。该脚本只适配唯一的 OpenResty 主进程和模板指定的挂载，检查证书链、密钥、域名和站点配置再热加载。同步失败时复核并恢复原站点配置。安装同目录下的 `systemd/auth-system-certificate.service` 和 `.timer`，重载 systemd 并启用定时器。新证书与现网一致时不触发热加载。参见 [Certbot 续期钩子](https://eff-certbot.readthedocs.io/en/stable/using.html#renewing-certificates) 与 [Nginx 热加载](https://nginx.org/en/docs/control.html)。
5. 验证 HTTPS 首页、静态资源、`/live`、`/health`、`/api/public/init` 与客户端只读查询。外网 `/metrics` 和 `/api/setup` 应为 404。确认现有其他站点状态未变。原管理员首次登录需绑定验证器并离线保存恢复码。

## 5. 切换和回退

- 开放客户写入前验证新库业务数据与原始快照一致，确认运行账号没有旧库权限。维护窗口内发生故障时，先切回维护响应并停止新服务。仅当旧应用、旧库、密钥和入口均可用且没有新增业务写入时才允许整套回切。
- 已经产生新写入时，先备份当前库，核对发卡、续期、收款和售后增量，恢复至独立库验证后再开放。不能直接用旧快照覆盖新库。只找到旧库时，保留维护页并恢复到验证过的版本。
- 原生服务模板不会自动启用数据库定时备份或通知。单次快照只保护对应时间点。长期运营需要独立保管密钥、异地备份、恢复演练和告警收件人。证书续期定时器只管理本项目证书。
