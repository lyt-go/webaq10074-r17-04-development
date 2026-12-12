// 资源预算夹具服务器：托管构建好的公开目录，对 48 KiB 无障碍说明提供
// “正文闸门”（hold：先发响应头、暂缓正文）与字节计数，供验收脚本制造
// “请求已开始、正文未到达”的交错时序，并核对设备实际收到的正文字节。
// 所有响应都不压缩、no-store；.txt 始终以 identity 原始字节发送。
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '/tmp/quota-runtime/public');
const port = Number(process.argv[3] ?? 5821);
const FIXTURE_SUFFIX = '/reader-attachments/accessible.txt';
const TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.txt', 'text/plain; charset=utf-8'],
  ['.svg', 'image/svg+xml'], ['.png', 'image/png'], ['.ico', 'image/x-icon'],
  ['.woff2', 'font/woff2'], ['.map', 'application/json'],
]);

const control = {
  mode: 'fast', // 'fast' | 'hold'
  gate: null,
  gateWaiters: [],
  resetAt: new Date().toISOString(),
  requests: [],
  seq: 0,
};

function stats() {
  const fixture = control.requests.filter(r => r.url.endsWith(FIXTURE_SUFFIX));
  return {
    mode: control.mode,
    resetAt: control.resetAt,
    fixtureRequests: fixture.length,
    fixtureBodyBytesWritten: fixture.reduce((sum, r) => sum + (r.bodyBytesWritten || 0), 0),
    fixtureCompleted: fixture.filter(r => r.state === 'complete').length,
    fixtureAborted: fixture.filter(r => r.state === 'aborted').length,
    requests: control.requests,
  };
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function serveStatic(req, res, url) {
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const filePath = normalize(join(root, '.' + pathname));
  const inside = relative(root, filePath);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    res.writeHead(404).end('not found');
    return;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error('not file');
    const data = await readFile(filePath);
    const isFixture = pathname.endsWith(FIXTURE_SUFFIX);
    const record = isFixture ? {
      id: ++control.seq, url: pathname, at: new Date().toISOString(),
      remotePort: req.socket.remotePort, state: 'started', bodyBytesWritten: 0,
      bytes: data.length, mode: control.mode,
    } : null;
    if (record) control.requests.push(record);

    const headers = {
      'Content-Type': TYPES.get(extname(filePath).toLowerCase()) ?? 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    };
    if (isFixture) headers['X-Quota-Fixture'] = 'accessible-48k-uncompressed';

    if (isFixture && control.mode === 'hold') {
      // 先发响应头（fetch 此时已拿到 response），正文等闸门释放；客户端中止则记 aborted。
      res.writeHead(200, headers);
      let settled = false;
      let resolveGate;
      const gate = new Promise(resolve => { resolveGate = resolve; });
      const waiter = { resolve: () => resolveGate(), record };
      control.gateWaiters.push(waiter);
      const onClose = () => {
        if (settled) return;
        settled = true;
        record.state = 'aborted';
        control.gateWaiters = control.gateWaiters.filter(w => w !== waiter);
        resolveGate();
      };
      req.on('close', onClose);
      await gate;
      req.off('close', onClose);
      if (res.writableEnded || req.destroyed) {
        record.state = 'aborted';
        return;
      }
      settled = true;
      record.state = 'complete';
      record.bodyBytesWritten = data.length;
      res.end(data);
      return;
    }

    res.writeHead(200, headers);
    if (isFixture) {
      record.state = 'complete';
      record.bodyBytesWritten = data.length;
    }
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch {
    if (!res.headersSent) res.writeHead(404, { 'Cache-Control': 'no-store' }).end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (url.pathname === '/__control/stats' && req.method === 'GET') {
      json(res, 200, stats());
      return;
    }
    if (url.pathname === '/__control/mode' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body || '{}');
          if (parsed.mode !== 'fast' && parsed.mode !== 'hold') throw new Error('mode');
          control.mode = parsed.mode;
          json(res, 200, { ok: true, mode: control.mode });
        } catch (error) {
          json(res, 400, { ok: false, error: String(error.message) });
        }
      });
      return;
    }
    if (url.pathname === '/__control/release' && req.method === 'POST') {
      const waiters = control.gateWaiters.splice(0);
      for (const waiter of waiters) waiter.resolve();
      json(res, 200, { ok: true, released: waiters.length });
      return;
    }
    if (url.pathname === '/__control/reset' && req.method === 'POST') {
      const waiters = control.gateWaiters.splice(0);
      for (const waiter of waiters) waiter.resolve();
      control.requests = [];
      control.seq = 0;
      control.resetAt = new Date().toISOString();
      json(res, 200, { ok: true });
      return;
    }
    await serveStatic(req, res, url);
  } catch (error) {
    if (!res.headersSent) json(res, 500, { error: String(error?.stack ?? error) });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`quota fixture server on http://127.0.0.1:${port} root=${root}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
