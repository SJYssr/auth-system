require('dotenv').config({path:require('node:path').join(__dirname,'../.env')});
const pool = require('../src/config/db');
const journal = require('../src/services/securityJournal');
journal.verify(process.env.AUDIT_ANCHOR)
  .then(result => console.log(JSON.stringify(result)))
  .catch(err => {
    console.error('审计核验失败', err.code || err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
