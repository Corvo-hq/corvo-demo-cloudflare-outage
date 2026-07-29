'use strict';

const { parentPort } = require('worker_threads');

// The vulnerable WAF regex from Cloudflare's 2019-07-02 outage
const WAF_XSS_RULE = /(?:(?:"|'|\]|\}|\\|\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\)+)[)]*;?((?:\s|-|~|!|\{\}|\\|\||\+)*.*(?:.*=.*)))/i;

parentPort.on('message', (payload) => {
  const start = process.hrtime.bigint();
  const matched = WAF_XSS_RULE.test(payload);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  parentPort.postMessage({ matched, elapsedMs, payloadLength: payload.length });
});
