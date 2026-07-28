'use strict';

const http = require('http');

const PORT = process.env.PORT || 8080;
const MAX_PAYLOAD_CHARS = 300000;

// Reproduced from Cloudflare's own postmortem of the 2019-07-02 outage:
// https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/
// Deployed as a WAF "XSS protection" managed rule. The `.*.*=.*` fragment
// near the end is the culprit: two unanchored `.*` wildcards ahead of a
// literal `=` force the backtracking engine to retry an enormous number of
// ways to split the string once no `=` is found in it.
const WAF_XSS_RULE = /(?:(?:"|'|\]|\}|\\|\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\+)+[)]*;?((?:\s|-|~|!|\{\}|\|\||\+)*.*(?:.*=.*)))/i;

function scan(payload) {
  const start = process.hrtime.bigint();
  const matched = WAF_XSS_RULE.test(payload);
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  return { matched, elapsedMs, payloadLength: payload.length };
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(data);
}

function readBody(req, limit, cb) {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => cb(Buffer.concat(chunks).toString('utf8')));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const instance = process.env.K_REVISION || 'local';

  // Note: "/healthz" is intercepted by Google's frontend on Cloud Run and
  // never reaches this container, so the liveness probe lives at "/ping".
  if (url.pathname === '/ping') {
    return sendJson(res, 200, { status: 'ok', instance, uptimeSec: process.uptime() });
  }

  if (url.pathname === '/' && req.method === 'GET') {
    return sendJson(res, 200, {
      name: 'corvo-demo-cloudflare-outage',
      about:
        'Reproduces the root cause of the Cloudflare 2019-07-02 outage: a WAF regex rule ' +
        'vulnerable to catastrophic backtracking, which pegs CPU and stalls every other ' +
        'request on the same single-threaded worker.',
      sources: [
        'https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/',
        'https://blog.cloudflare.com/cloudflare-outage/',
      ],
      endpoints: {
        'GET /ping': 'liveness check, always instant',
        'POST /waf/scan': 'body: {"payload": "<string>"} — runs the vulnerable WAF regex against payload',
        'GET /waf/attack?n=<int>': 'convenience: builds "1" + "x".repeat(n) (no "=") and runs the same scan',
      },
      demoValues: {
        'n=1000': '~instant (baseline)',
        'n=20000': '~0.6s',
        'n=50000': '~3-4s',
        'n=100000+': 'stalls the whole process (CPU pegged, mirrors the real 502s)',
      },
    });
  }

  if (url.pathname === '/waf/attack' && req.method === 'GET') {
    const requested = parseInt(url.searchParams.get('n') || '1000', 10);
    const n = Math.min(Number.isFinite(requested) ? Math.max(requested, 0) : 1000, MAX_PAYLOAD_CHARS);
    const payload = '1' + 'x'.repeat(n);
    const result = scan(payload);
    return sendJson(res, 200, { input: `"1" + "x"*${n}`, ...result });
  }

  if (url.pathname === '/waf/scan' && req.method === 'POST') {
    return readBody(req, MAX_PAYLOAD_CHARS, (raw) => {
      let payload;
      try {
        const body = raw ? JSON.parse(raw) : {};
        payload = typeof body.payload === 'string' ? body.payload : '';
      } catch (err) {
        return sendJson(res, 400, { error: 'invalid JSON body, expected {"payload": "<string>"}' });
      }
      if (payload.length > MAX_PAYLOAD_CHARS) {
        return sendJson(res, 400, { error: `payload too large, max ${MAX_PAYLOAD_CHARS} chars` });
      }
      const result = scan(payload);
      return sendJson(res, 200, result);
    });
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`corvo-demo-cloudflare-outage listening on :${PORT}`);
});
