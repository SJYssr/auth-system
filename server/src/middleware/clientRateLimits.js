const crypto = require('node:crypto');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const MySQLStore = require('../utils/rateLimitStore');
const { getPepper } = require('../utils/cardCrypto');

const address = req => ipKeyGenerator(req.ip);
const field = (value,max) => typeof value==='string' && value.length<=max ? value : '';
function keyFor(name) {
  return req => {
    const softid = field(req.body?.Softid,18).toUpperCase();
    const value = field(req.body?.[name],128);
    return crypto.createHmac('sha256',getPepper())
      .update(JSON.stringify(['throttle',address(req),softid,name,value])).digest('hex');
  };
}
function limiter(namespace, max, keyGenerator, options={}) {
  return rateLimit({
    windowMs:60000, max, keyGenerator, store:new MySQLStore(namespace),
    handler:(_req,res) => res.status(429).json({errcode:'-1009'}),
    ...options
  });
}

function install(app) {
  // A large office may share one egress. Use a coarse outer bound, then
  // independently constrain each device/card and repeated authentication failures.
  app.post('/login',
    limiter('login-ip', 240, address),
    limiter('login-card', 15, keyFor('Card')),
    limiter('login-device', 45, keyFor('Mac')),
    limiter('login-failed', 40, address, {
      skipSuccessfulRequests:true,
      requestWasSuccessful:(_req,res)=>res.locals.authorized === true || res.locals.upgrade === true
    })
  );
  app.post('/heartbeat',limiter('heartbeat-ip',6000,address),limiter('heartbeat-session',20,keyFor('Token')));
  app.post(['/logout','/expiry'],limiter('session-ip',1200,address),limiter('session-card',30,keyFor('Card')));
  app.post(['/announcement','/version','/download','/usage','/purchase'],limiter('info-ip',600,address));
}
module.exports = install;
