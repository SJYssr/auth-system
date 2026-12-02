// Optional source deployment job. Compose runs the same script in a MySQL client container.
const { execFile } = require('node:child_process');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const backupScript = path.join(__dirname, '../../scripts/mysql-backup.sh');

function startBackupJob() {
  if (process.env.BACKUP_ENABLED !== 'true') return;

  async function backup() {
    let delay = 24 * 60 * 60 * 1000;
    try {
      const { stdout } = await run('bash', [backupScript, 'once']);
      console.log('数据库备份完成:', stdout.trim());
    } catch (err) {
      delay = 5 * 60 * 1000;
      console.error('数据库备份失败，5 分钟后重试:', err.stderr || err.message);
    }
    setTimeout(backup, delay).unref();
  }

  void backup();
}

module.exports = { startBackupJob };
