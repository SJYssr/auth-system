// Administrative fixtures issue deterministic test credentials and may delete
// fixture users. Never allow the application's fallback .env to select a live DB.
const local = ['127.0.0.1','localhost','::1'].includes(process.env.DB_HOST);
const disposable = /^auth_system_acceptance_[a-f0-9]+$/.test(process.env.DB_NAME || '');
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.DB_NAME==='auth-system';
if (!local || !(disposable || ci)) {
  throw new Error('请为测试单独提供本机临时数据库 auth_system_acceptance_<十六进制随机后缀>');
}

// Keep the driver and SQL NOW() aligned with server/src/config/db.js. A UTC
// runner must not create a step-up window that is already eight hours old.
module.exports = async function fixtureConnection() {
  const {DB_HOST:host,DB_USER:user,DB_PORT:port,DB_PASSWORD:password,DB_NAME:database} = process.env;
  if (!user || !password || !Number.isSafeInteger(Number(port)) || Number(port)<1 || Number(port)>65535) {
    throw new Error('请显式提供临时库的 DB_PORT、DB_USER 和 DB_PASSWORD');
  }
  const conn = await require('mysql2/promise').createConnection({
    host, user, password, database, port:Number(port), charset:'utf8mb4', connectTimeout:10000, timezone:'+08:00'
  });
  try {
    await conn.query("SET SESSION time_zone = '+08:00'");
    return conn;
  } catch (err) {
    await conn.end();
    throw err;
  }
};
