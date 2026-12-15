/**
 * MySQL 数据库连接池
 */
const mysql = require('mysql2/promise');
require('dotenv').config();

const required = ['DB_HOST', 'DB_PORT', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`缺少必需的环境变量: ${key}`);
    process.exit(1);
  }
}

const limit = process.env.DB_POOL_LIMIT ?? '20';
if (!/^(?:[2-9]|[1-9][0-9]|100)$/.test(limit)) {
  throw new Error('DB_POOL_LIMIT 必须为 2 到 100 之间的整数');
}

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: Number(limit),
  ...(process.env.DB_POOL_LIMIT ? { maxIdle: Math.min(4, Number(limit) - 1) } : {}),
  queueLimit: 100,
  connectTimeout: 5000,
  supportBigNumbers: true,
  timezone: '+08:00'
});

// 会话时区对齐到 +08:00：SQL 侧求值的 NOW()/INTERVAL 必须与 timezone: '+08:00'
// 的 JS Date 写入同口径，否则在 UTC 时区的 MySQL（如官方 docker 镜像）上
// token 有效期会被悄悄缩短 8 小时、expires_at 与 NOW() 的比较整体错位。
// 事件在建连时触发，SET 是该连接命令队列的第一条，先于任何业务查询
pool.pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+08:00'");
});

pool.pool.on('enqueue', require('../utils/observability').recordPoolEnqueue);

module.exports = pool;
