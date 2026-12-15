// Administrative fixtures issue deterministic test credentials and may delete
// fixture users. Never allow the application's fallback .env to select a live DB.
const local = ['127.0.0.1','localhost','::1'].includes(process.env.DB_HOST);
const disposable = /^auth_system_acceptance_[a-f0-9]+$/.test(process.env.DB_NAME || '');
const ci = process.env.GITHUB_ACTIONS === 'true' && process.env.DB_NAME==='auth-system';
if (!local || !(disposable || ci)) {
  throw new Error('请为测试单独提供本机临时数据库 auth_system_acceptance_<十六进制随机后缀>');
}
