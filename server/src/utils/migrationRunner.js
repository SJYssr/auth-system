/**
 * 轻量级数据库迁移工具（无 ORM 依赖）
 *
 * 工作流：
 *   1. 启动时调用 runMigrations()，检查 schema_migrations 表
 *   2. 扫描 migrations/ 目录下的 SQL 和 JS 文件，按文件名排序
 *   3. 持有库级迁移锁，逐个执行未应用的迁移。MySQL DDL 会隐式提交
 *   4. 记录已执行的迁移到 schema_migrations 表
 *
 * 迁移文件命名约定：
 *   001_initial.sql
 *   002_admin_quota.sql
 *   003_owner.sql
 *   ...
 *
 * 每个文件可以包含多条 SQL 语句，以分号分隔。
 */

const fs = require('fs');
const path = require('path');
const pool = require('../config/db');

const MIGRATIONS_DIR = path.join(__dirname, '../../migrations');

/** 确保 schema_migrations 表存在 */
async function ensureMigrationsTable(db = pool) {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}

/** 获取已应用的迁移版本列表 */
async function getAppliedMigrations(db = pool) {
  await ensureMigrationsTable(db);
  const [rows] = await db.execute('SELECT version FROM schema_migrations ORDER BY version');
  return new Set(rows.map(r => r.version));
}

/** 将 SQL 文件按分号拆分为多条语句（简易拆分，不处理存储过程中的分号） */
function splitSql(sql) {
  const statements = [];
  let current = '';
  let inString = false;
  let stringChar = '';
  let inComment = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 行注释 --：整行丢弃，避免注释文本混入语句块
    // （此前注释被并入 current，导致"注释开头"的语句块被 startsWith('--') 整段静默丢弃）
    if (!inString && ch === '-' && next === '-') {
      inComment = true;
      continue;
    }
    if (inComment && ch === '\n') {
      inComment = false;
      current += ch;
      continue;
    }
    if (inComment) {
      continue;
    }

    // 字符串跟踪
    if (!inString && (ch === "'" || ch === '"')) {
      inString = true;
      stringChar = ch;
    } else if (inString && ch === stringChar) {
      inString = false;
    }

    current += ch;

    // 分号分隔（不在字符串中）
    if (ch === ';' && !inString) {
      const stmt = current.trim();
      if (stmt && !stmt.startsWith('--')) {
        statements.push(stmt);
      }
      current = '';
    }
  }
  // 最后一条（无分号结尾）
  const last = current.trim();
  if (last && !last.startsWith('--')) {
    statements.push(last);
  }
  return statements;
}

async function columnExists(conn, table, column) {
  const [rows] = await conn.execute(
    'SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
    [table, column]
  );
  return rows.length > 0;
}

async function indexExists(conn, table, index) {
  const [rows] = await conn.execute(
    'SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1',
    [table, index]
  );
  return rows.length > 0;
}

/**
 * 语句目标对象是否已存在：全新部署用 schema.sql 建库后重放迁移会撞到
 * 重复列/重复索引（MySQL 8 不支持 ADD COLUMN IF NOT EXISTS），此处预检跳过
 */
async function statementTargetExists(conn, stmt) {
  const s = stmt.replace(/`/g, '').replace(/\s+/g, ' ').trim();
  let m = s.match(/^ALTER TABLE (\w+) ADD COLUMN (\w+)/i);
  if (m) return columnExists(conn, m[1], m[2]);
  m = s.match(/^ALTER TABLE (\w+) ADD (?:UNIQUE )?(?:INDEX|KEY) (\w+)/i);
  if (m) return indexExists(conn, m[1], m[2]);
  m = s.match(/^ALTER TABLE (\w+) ADD CONSTRAINT (\w+) FOREIGN KEY/i);
  if (m) {
    const [keys] = await conn.execute(
      'SELECT 1 FROM INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?',
      [m[1], m[2]]
    );
    return keys.length > 0;
  }
  return false;
}

/**
 * 执行所有待应用的迁移
 * @returns {Promise<string[]>} 已应用的迁移版本列表
 */
async function runMigrations({ mode = 'apply' } = {}) {
  if (!['apply', 'verify'].includes(mode)) throw new Error('DB_MIGRATION_MODE 只能为 apply 或 verify');
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    throw new Error('缺少数据库迁移目录，拒绝启动');
  }

  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => /\.(sql|js)$/.test(f))
    .sort();
  if (!files.length) throw new Error('数据库迁移目录为空，拒绝启动');
  const newlyApplied = [];
  const conn = await pool.getConnection();
  try {
    // One connection owns this lock throughout, including DDL's implicit commits.
    const [[lock]] = await conn.execute("SELECT GET_LOCK(SHA2(CONCAT('auth-migrations:', DATABASE()), 256), 120) AS acquired");
    if (lock.acquired !== 1) throw new Error('等待数据库迁移锁超时');
    const { checkKey, initializeKey } = require('./storageKey');
    if (mode === 'verify') {
      // 使用独立的迁移账号时，常驻进程连 CREATE TABLE IF NOT EXISTS 也无需执行。
      // 同时拒绝旧代码连接已经升级过的库，避免意外回滚到不兼容的版本。
      const [rows] = await conn.execute('SELECT version FROM schema_migrations');
      const applied = new Set(rows.map(row => row.version));
      if (files.length !== applied.size || files.some(file => !applied.has(path.parse(file).name))) {
        throw new Error('数据库迁移版本与当前代码不一致，需使用匹配的版本和迁移账号完成升级');
      }
      await checkKey(conn);
      return [];
    }
    const applied = await getAppliedMigrations(conn);
    const pinned = applied.has('021_storage_key');
    if (pinned) await checkKey(conn);
    else if (applied.has('016_verified_card_storage')) {
      // Existing encrypted installations must prove possession before applying new DDL.
      await require('./storageKey').checkExistingCard(conn);
    }
    for (const file of files) {
      const version = path.parse(file).name;
      if (applied.has(version)) continue;
      const filePath = path.join(MIGRATIONS_DIR, file);
      await conn.beginTransaction();
      try {
        if (file.endsWith('.js')) {
          await require(filePath)(conn);
        } else {
          for (const stmt of splitSql(fs.readFileSync(filePath, 'utf8'))) {
            if (await statementTargetExists(conn, stmt)) continue;
            await conn.query(stmt);
          }
        }
        if (version === '021_storage_key') await initializeKey(conn);
        await conn.execute('INSERT INTO schema_migrations (version) VALUES (?)', [version]);
        await conn.commit();
        newlyApplied.push(version);
        console.log(`✅ 迁移已应用: ${version}`);
      } catch (err) {
        await conn.rollback().catch(() => {});
        console.error(`❌ 迁移失败: ${version}`, err.code || 'migration_failed');
        throw err;
      }
    }
    await checkKey(conn);
  } finally {
    try {
      await conn.execute("SELECT RELEASE_LOCK(SHA2(CONCAT('auth-migrations:', DATABASE()), 256))");
      conn.release();
    } catch {
      conn.destroy();
    }
  }

  if (newlyApplied.length === 0) {
    console.log('数据库迁移：无待执行迁移');
  } else {
    console.log(`数据库迁移完成：已应用 ${newlyApplied.length} 个迁移`);
  }
  return newlyApplied;
}

module.exports = { runMigrations, ensureMigrationsTable, getAppliedMigrations };