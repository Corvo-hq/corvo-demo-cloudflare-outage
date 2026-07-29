'use strict';

const http = require('http');
const { Worker } = require('worker_threads');
const path = require('path');

const PORT = process.env.PORT || 8080;
const MAX_PAYLOAD_CHARS = 300000;
const REGEX_TIMEOUT_MS = parseInt(process.env.REGEX_TIMEOUT_MS || '30000', 10);

// Run the vulnerable WAF regex in a worker thread with a hard timeout.
// This prevents a single regex from stalling the entire Node.js process.
// If the worker doesn't complete within REGEX_TIMEOUT_MS, it's terminated
// and we return a controlled error response.
function scanWithTimeout(payload) {
  return new Promise((resolve, reject) => {
    const workerPath = path.join(__dirname, 'worker.js');
    const worker = new Worker(workerPath);

    const timer = setTimeout(() => {
      worker.terminate();
      reject(new Error('REGEX_TIMEOUT'));
    }, REGEX_TIMEOUT_MS);

    worker.on('message', (result) => {
      clearTimeout(timer);
      resolve(result);
    });

    worker.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    worker.postMessage(payload);
  });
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

  if (url.pathname === '/ping') {
    return sendJson(res, 200, { status: 'ok', instance, uptimeSec: process.uptime() });
  }

  if (url.pathname === '/' && req.method === 'GET') {
    return sendJson(res, 200, {
      name: 'corvo-demo-cloudflare-outage',
      about:
        'Reproduces the root cause of the Cloudflare 2019-07-02 outage: a WAF regex rule ' +
        'vulnerable to catastrophic backtracking. Now uses worker_threads with a hard timeout ' +
        'to prevent stalling the entire process.',
      timeout: `${REGEX_TIMEOUT_MS}ms`,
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
        'n=100000+': 'may timeout, returns controlled error instead of stalling process',
      },
    });
  }

  if (url.pathname === '/waf/attack' && req.method === 'GET') {
    const requested = parseInt(url.searchParams.get('n') || '1000', 10);
    const n = Math.min(Number.isFinite(requested) ? Math.max(requested, 0) : 1000, MAX_PAYLOAD_CHARS);
    const payload = '1' + 'x'.repeat(n);

    scanWithTimeout(payload)
      .then((result) => sendJson(res, 200, { input: `"1" + "x"*${n}`, ...result }))
      .catch((err) => {
        if (err.message === 'REGEX_TIMEOUT') {
          return sendJson(res, 504, {
            error: 'regex_timeout',
            message: `Regex execution exceeded ${REGEX_TIMEOUT_MS}ms timeout`,
            input: `"1" + "x"*${n}`,
            payloadLength: n,
          });
        }
        sendJson(res, 500, { error: 'internal_error', message: err.message });
      });
    return;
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
      scanWithTimeout(payload)
        .then((result) => sendJson(res, 200, result))
        .catch((err) => {
          if (err.message === 'REGEX_TIMEOUT') {
            return sendJson(res, 504, {
              error: 'regex_timeout',
              message: `Regex execution exceeded ${REGEX_TIMEOUT_MS}ms timeout`,
              payloadLength: payload.length,
            });
          }
          sendJson(res, 500, { error: 'internal_error', message: err.message });
        });
    });
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`corvo-demo-cloudflare-outage listening on :${PORT} (regex timeout: ${REGEX_TIMEOUT_MS}ms)`);
});
