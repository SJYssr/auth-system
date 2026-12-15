// 使用单独账号离线迁移，先核对命令行给定的目标，防止误读开发目录中的 .env。
const [target, flag] = process.argv.slice(2);
const required = ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME', 'CARD_PEPPER'];
if (required.some(key => !process.env[key]) || !target || target !== process.env.DB_NAME ||
    (flag !== undefined && flag !== '--verify') || process.argv.length > 4) {
  console.error('请显式提供数据库环境变量和 CARD_PEPPER，并运行 node scripts/migrate.js <与 DB_NAME 相同的目标库> [--verify]');
  process.exit(2);
}
const pool = require('../src/config/db');
const { runMigrations } = require('../src/utils/migrationRunner');
const { ensurePepper } = require('../src/utils/cardCrypto');

async function main() {
  ensurePepper();
  const [[row]] = await pool.query('SELECT DATABASE() AS current_db');
  if (row.current_db !== target) throw new Error('数据库连接与指定目标不一致');
  await runMigrations({ mode: flag === '--verify' ? 'verify' : 'apply' });
  console.log('目标库迁移及密钥校验成功');
}

main().catch(err => {
  console.error('迁移校验失败', err.code || err.message);
  process.exitCode = 1;
}).finally(() => pool.end());
