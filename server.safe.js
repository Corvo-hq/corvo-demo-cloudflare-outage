'use strict';

// This is the actual fix for the vulnerability server.js reproduces — not
// just an alert suppression. It answers the same API with the same WAF
// rule, but bounds how much damage that rule can do.
//
// Cloudflare's own postmortem fix wasn't "patch this one regex" — it was
// moving their WAF to an engine with a bounded, predictable execution cost
// per rule, because you can't audit every future rule for catastrophic
// backtracking by hand. This file reproduces that idea at small scale:
// each scan runs on a worker_thread with a hard wall-clock budget. If a
// rule is still running past that budget, we forcibly terminate() the
// worker — something you can never do to a synchronous regex.test() call
// blocking your own main thread — and treat it as "scan skipped", instead
// of letting it burn CPU indefinitely and stall every other request.
//
// Compare against server.js: same n=100000 payload that stalls /ping for
// ~14s there returns { aborted: true } here in well under a second, and
// /ping never stalls at all.

const http = require('http');
const { Worker } = require('worker_threads');

const PORT = process.env.PORT || 8080;
const MAX_PAYLOAD_CHARS = 300000;
const SCAN_TIMEOUT_MS = parseInt(process.env.SCAN_TIMEOUT_MS || '200', 10);

// Same rule as server.js, from Cloudflare's 2019-07-02 postmortem.
const WAF_XSS_RULE_SOURCE =
  '(?:(?:"|\'|\\]|\\}|\\\\|\\d|(?:nan|infinity|true|false|null|undefined|symbol|math)|`|-|\\+)+[)]*;?((?:\\s|-|~|!|\\{\\}|\\|\\||\\+)*.*(?:.*=.*)))';

const WORKER_SRC = `
  const { parentPort, workerData } = require('worker_threads');
  const rule = new RegExp(workerData.source, 'i');
  parentPort.postMessage({ matched: rule.test(workerData.payload) });
`;

function scanBounded(payload) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint();
    const worker = new Worker(WORKER_SRC, {
      eval: true,
      workerData: { source: WAF_XSS_RULE_SOURCE, payload },
    });

    let settled = false;
    const elapsedMs = () => Number(process.hrtime.bigint() - start) / 1e6;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      resolve({
        aborted: true,
        matched: null,
        elapsedMs: elapsedMs(),
        payloadLength: payload.length,
        note: `scan aborted after ${SCAN_TIMEOUT_MS}ms budget — worker killed before it could block the process`,
      });
    }, SCAN_TIMEOUT_MS);

    worker.once('message', ({ matched }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ aborted: false, matched, elapsedMs: elapsedMs(), payloadLength: payload.length });
      worker.terminate();
    });

    worker.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        aborted: true,
        matched: null,
        elapsedMs: elapsedMs(),
        payloadLength: payload.length,
        note: `worker error: ${err.message}`,
      });
    });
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
      name: 'corvo-demo-cloudflare-outage (fixed variant)',
      about:
        'Same WAF rule as server.js, but each scan runs on a worker_thread with a ' +
        `${SCAN_TIMEOUT_MS}ms hard budget. Exceeding it terminates the worker instead of ` +
        'blocking the process — the actual fix for the Cloudflare 2019-07-02 root cause, ' +
        'not just an alert suppression.',
      compareWith: 'server.js — same endpoints, same rule, no bound',
      endpoints: {
        'GET /ping': 'liveness check, always instant, never stalls even under attack',
        'POST /waf/scan': 'body: {"payload": "<string>"} — bounded scan',
        'GET /waf/attack?n=<int>': 'convenience: builds "1" + "x".repeat(n) and runs a bounded scan',
      },
    });
  }

  if (url.pathname === '/waf/attack' && req.method === 'GET') {
    const requested = parseInt(url.searchParams.get('n') || '1000', 10);
    const n = Math.min(Number.isFinite(requested) ? Math.max(requested, 0) : 1000, MAX_PAYLOAD_CHARS);
    const payload = '1' + 'x'.repeat(n);
    return scanBounded(payload).then((result) => sendJson(res, 200, { input: `"1" + "x"*${n}`, ...result }));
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
      scanBounded(payload).then((result) => sendJson(res, 200, result));
    });
  }

  sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`corvo-demo-cloudflare-outage (fixed variant) listening on :${PORT}`);
});
