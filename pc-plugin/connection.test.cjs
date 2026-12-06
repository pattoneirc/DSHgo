// Run with: node --test connection.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { once } = require('node:events');
const os = require('node:os');
const {execFileSync} = require('node:child_process');

function bridge(env = {}) {
  const file = path.join(__dirname, 'bridge/dsh-phone-proxy.cjs');
  const full = fs.readFileSync(file, 'utf8').replace(/\r\n/g,'\n');
  const boundary='\nhttp\n  .createServer';
  assert.ok(full.includes(boundary),'test must exclude all production listener startup');
  const source=full.split(boundary)[0];
  const context = vm.createContext({
    require: require('node:module').createRequire(file), console, Buffer, setTimeout, clearTimeout,
    setInterval, clearInterval, URL, __dirname: path.dirname(file),
    process: { env: { ...env }, argv: [], on() {} },
  });
  vm.runInContext(source, context);
  return context;
}

async function listen(t, server) {
  // Upgraded (WebSocket) sockets leave the server's own connection tracking,
  // so closeAllConnections() alone would leave server.close() waiting forever.
  const sockets = new Set();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    server.closeAllConnections?.();
    server.close();
  });
  return server.address().port;
}

async function request(t, port, options = {}) {
  const req = http.request({ host: '127.0.0.1', port, ...options });
  req.on('error', () => {});
  t.after(() => req.destroy());
  const response = once(req, 'response');
  req.end(options.body);
  const [res] = await response;
  return res;
}

async function body(res) {
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('SSE arrives before upstream finishes and is not gzip buffered', { timeout: 4000 }, async (t) => {
  let upstream;
  const target = await listen(t, http.createServer((req, res) => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
  }));
  const b = bridge();
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { headers: { 'accept-encoding': 'gzip' } });
  const [chunk] = await once(res, 'data');
  assert.equal(chunk.toString(), 'data: first\n\n');
  assert.equal(res.headers['content-encoding'], undefined);
  assert.equal(upstream.writableEnded, false);
  upstream.end();
});

test('gzip sends incremental data and preserves JSON content', { timeout: 4000 }, async (t) => {
  let upstream;
  const target = await listen(t, http.createServer((req, res) => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'application/json', vary: 'Origin' });
    res.write('{"value":');
  }));
  const b = bridge();
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { headers: { 'accept-encoding': 'gzip' } });
  const gunzip = zlib.createGunzip();
  res.pipe(gunzip);
  const [first] = await once(gunzip, 'data');
  assert.equal(first.toString(), '{"value":');
  assert.equal(upstream.writableEnded, false);
  assert.match(res.headers.vary, /Origin, Accept-Encoding/);
  const rest = body(gunzip);
  upstream.end('42}');
  assert.equal(first.toString() + (await rest).toString(), '{"value":42}');
});

test('compressed HTML installs transport before DSH boot and is never cached', async t => {
  const html = '<!doctype html><html><head><meta charset="utf-8"><script src="/boot.js"></script></head><body>濞村鐦い鐢告桨</body></html>';
  const target = await listen(t, http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', etag: 'old-tag', 'cache-control': 'max-age=3600' });
    res.end(zlib.gzipSync(html));
  }));
  const b = bridge();
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { headers: { 'accept-encoding': 'gzip' } });
  const output = zlib.gunzipSync(await body(res)).toString('utf8');
  assert.equal(output, html.replace('<head>', '<head><script src="/__dsh/polyfill.js"></script><script src="/__dsh/diag.js"></script><script src="/__dsh/transport.js"></script>'));
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers.etag, undefined);
  assert.equal(res.headers['cross-origin-embedder-policy'],undefined);
  assert.equal(res.headers['cross-origin-opener-policy'],undefined);
});

test('API replies override stale upstream caching', async t => {
  const target = await listen(t, http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'max-age=86400' });
    res.end('{}');
  }));
  const b = bridge();
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { path: '/api/features' });
  await body(res);
  assert.equal(res.headers['cache-control'], 'no-store');
});

test('canceling a stream releases the upstream connection', { timeout: 4000 }, async (t) => {
  let upstream;
  const target = await listen(t, http.createServer((req, res) => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: open\n\n');
  }));
  const b = bridge();
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy);
  const closed = once(upstream, 'close');
  res.destroy();
  await closed;
  assert.equal(upstream.destroyed, true);
});

test('a reset after receiving POST does not replay the command', { timeout: 4000 }, async (t) => {
  let calls = 0;
  let received;
  const target = await listen(t, http.createServer(async (req) => {
    calls++;
    received = (await body(req)).toString();
    req.socket.destroy();
  }));
  const b = bridge();
  b.target = target;
  vm.runInContext('discoverAppPort = async () => target', b);
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { method: 'POST', body: 'command=run' });
  await body(res);
  assert.equal(res.statusCode, 503);
  assert.equal(received, 'command=run');
  assert.equal(calls, 1);
});

test('a failed GET retries once against the discovered port', { timeout: 4000 }, async (t) => {
  const target = await listen(t, http.createServer((req, res) => res.end('recovered')));
  const failed = await listen(t, http.createServer(req => req.socket.destroy()));
  const b = bridge();
  b.target = target;
  vm.runInContext('discoverAppPort = async () => target', b);
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, failed, false)));
  const res = await request(t, proxy);
  assert.equal((await body(res)).toString(), 'recovered');
});

test('concurrent discovery shares one scan', async () => {
  const b = bridge();
  vm.runInContext('scanAppPort = () => new Promise(resolve => { finishScan = resolve; })', b);
  const first = b.discoverAppPort();
  assert.equal(b.discoverAppPort(), first);
  b.finishScan(4505);
  assert.equal(await first, 4505);
  const second = b.discoverAppPort();
  assert.notEqual(second, first);
  b.finishScan(4506);
  assert.equal(await second, 4506);
});

test('WebSocket reset closes the other end without crashing the bridge', { timeout: 4000 }, async (t) => {
  let upstream;
  const targetServer = http.createServer();
  targetServer.on('upgrade', (req, socket) => {
    upstream = socket;
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const target = await listen(t, targetServer);
  const b = bridge();
  const proxyServer = http.createServer();
  proxyServer.on('upgrade', (req, socket, head) => b.proxyUpgrade(req, socket, head, target));
  const proxy = await listen(t, proxyServer);
  const client = net.connect(proxy, '127.0.0.1');
  t.after(() => { client.destroy(); upstream?.destroy(); });
  client.on('error', () => {});
  client.write('GET /socket HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  await once(client, 'data');
  const closed = once(client, 'close');
  upstream.resetAndDestroy();
  await closed;
  assert.equal(client.destroyed, true);
});

test('mobile fetch retries reads only and respects cancellation', async () => {
  const roots = ['../dsh-phone-app/res/raw', '../phone-app/res/raw'];
  const sourcePath = roots.map(p => path.resolve(__dirname, p, 'mobile_ui.js'))
    .find(p => fs.existsSync(p));
  const source = fs.readFileSync(sourcePath, 'utf8');
  const script = source.slice(source.indexOf('const originalFetch'), source.indexOf('const viewport'));
  let calls = 0;
  let failCount = 10;
  const context = vm.createContext({
    window: { fetch: async () => {
      calls++;
      if (calls <= failCount) throw new TypeError('network reset');
      return 'ok';
    }},
    setTimeout: (fn) => fn(), console,
  });
  vm.runInContext(script, context);
  await assert.rejects(context.window.fetch({ url: '/api/run', method: 'POST' }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(context.window.fetch('/api/run', { method: 'POST' }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(context.window.fetch('/api/read', { signal: { aborted: true } }));
  assert.equal(calls, 1);
  calls = 0;
  failCount = 2;
  assert.equal(await context.window.fetch('/api/read'), 'ok');
  assert.equal(calls, 3);
});

test('reinstall replaces plugin files without nesting directories', {
  skip: process.platform !== 'win32', timeout: 15000
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-install-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const install = () => execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'install.ps1')
  ], {env: {...process.env, DSH_HOME: '', USERPROFILE: home}, stdio: 'pipe', timeout: 6000});
  install();
  const destination = path.join(home, '.dsh/bundles/dsh-phone-remote');
  fs.writeFileSync(path.join(destination, 'lib/index.js'), 'outdated plugin');
  install();
  assert.equal(fs.readFileSync(path.join(destination, 'lib/index.js'), 'utf8'),
    fs.readFileSync(path.join(__dirname, 'lib/index.js'), 'utf8'));
  assert.equal(fs.existsSync(path.join(destination, 'lib/lib')), false);
  assert.equal(fs.existsSync(path.join(destination, 'bridge/bridge')), false);
});

test('the installer selects the bundle in dsh.profile.bundles and preserves the manifest', {
  skip: process.platform !== 'win32', timeout: 15000
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-select-'));
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  const profileDir = path.join(home, '.dsh/profiles/web');
  fs.mkdirSync(profileDir, {recursive: true});
  const manifest = path.join(profileDir, 'package.json');
  fs.writeFileSync(manifest, JSON.stringify({
    name: 'dsh-profile-web',
    private: true,
    dependencies: {'@deepseek-ai/dsh-base': '0.2.2-rc.5'},
    dsh: {profile: {bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']}},
  }, null, 2));
  const install = () => execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'install.ps1')
  ], {env: {...process.env, DSH_HOME: '', USERPROFILE: home}, stdio: 'pipe', timeout: 6000});

  install();
  const after = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(after.dsh.profile.bundles,
    ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-phone-remote']);
  assert.equal(after.name, 'dsh-profile-web');       // unrelated fields survive
  assert.equal(after.private, true);
  assert.equal(after.dependencies['@deepseek-ai/dsh-base'], '0.2.2-rc.5');
  assert.match(after.dependencies['dsh-phone-remote'], /^link:/);
  // No BOM: dsh's JSON.parse rejects one.
  assert.notEqual(fs.readFileSync(manifest).subarray(0, 3).toString('hex'), 'efbbbf');

  install(); // idempotent: still exactly one selection, unchanged otherwise
  const again = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.deepEqual(again.dsh.profile.bundles, after.dsh.profile.bundles);
});

test('the installer honours DSH_HOME instead of ~/.dsh', {
  skip: process.platform !== 'win32', timeout: 15000
}, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-home-'));
  const dshHome = path.join(home, 'custom-dsh-home');
  t.after(() => fs.rmSync(home, {recursive: true, force: true}));
  execFileSync('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'install.ps1')
  ], {env: {...process.env, USERPROFILE: home, DSH_HOME: dshHome}, stdio: 'pipe', timeout: 6000});
  assert.equal(fs.existsSync(path.join(dshHome, 'bundles/dsh-phone-remote/lib/index.js')), true);
  assert.equal(fs.existsSync(path.join(home, '.dsh/bundles')), false);
});

test('a stale app port is re-discovered instead of failing every later upgrade', { timeout: 4000 }, async (t) => {
  const targetServer = http.createServer();
  targetServer.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const target = await listen(t, targetServer);
  // Another web root the process happens to host: it answers the upgrade with a
  // plain 401, which is what the phone reports as ERR_WS_UPGRADE.
  const wrongServer = http.createServer();
  wrongServer.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
  });
  const wrong = await listen(t, wrongServer);
  const b = bridge();
  vm.runInContext('discoverAppPort = async () => ' + target, b);
  const proxyServer = http.createServer();
  proxyServer.on('upgrade', (req, socket, head) => b.proxyUpgrade(req, socket, head, wrong));
  const proxy = await listen(t, proxyServer);
  const client = net.connect(proxy, '127.0.0.1');
  t.after(() => client.destroy());
  client.on('error', () => {});
  client.write('GET /api/remote.mux HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  const [chunk] = await once(client, 'data');
  assert.match(chunk.toString(), /^HTTP\/1\.1 101/);
});

test('an upgrade against a refused port re-discovers and connects', { timeout: 4000 }, async (t) => {
  const targetServer = http.createServer();
  targetServer.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  const target = await listen(t, targetServer);
  // A port nothing listens on any more: the app restarted and picked a new one.
  const gone = http.createServer();
  gone.listen(0, '127.0.0.1');
  await once(gone, 'listening');
  const stale = gone.address().port;
  await new Promise((resolve) => gone.close(resolve));
  const b = bridge();
  vm.runInContext('discoverAppPort = async () => ' + target, b);
  const proxyServer = http.createServer();
  proxyServer.on('upgrade', (req, socket, head) => b.proxyUpgrade(req, socket, head, stale));
  const proxy = await listen(t, proxyServer);
  const client = net.connect(proxy, '127.0.0.1');
  t.after(() => client.destroy());
  client.on('error', () => {});
  client.write('GET /api/remote.mux HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  const [chunk] = await once(client, 'data');
  assert.match(chunk.toString(), /^HTTP\/1\.1 101/);
});

test('an unresolvable upgrade closes the socket instead of looping', { timeout: 4000 }, async (t) => {
  const wrongServer = http.createServer();
  wrongServer.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
  });
  const wrong = await listen(t, wrongServer);
  const b = bridge();
  b.counter = { scans: 0 };
  vm.runInContext('discoverAppPort = async () => { counter.scans++; return ' + wrong + '; }', b);
  const proxyServer = http.createServer();
  proxyServer.on('upgrade', (req, socket, head) => b.proxyUpgrade(req, socket, head, wrong));
  const proxy = await listen(t, proxyServer);
  const client = net.connect(proxy, '127.0.0.1');
  t.after(() => client.destroy());
  client.on('error', () => {});
  client.write('GET /api/remote.mux HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  await once(client, 'close');
  assert.equal(b.counter.scans, 1, 'one re-discovery, never a retry loop');
});

test('compatibility mode serves the workbench HTML byte for byte', async t => {
  const html = '<!doctype html><html><head><meta charset="utf-8"></head><body>娴嬭瘯鍘熸牱</body></html>';
  const gzipped = zlib.gzipSync(html);
  const target = await listen(t, http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': gzipped.length });
    res.end(gzipped);
  }));
  const b = bridge({ DSH_PHONE_NO_TRANSPORT: '1' });
  const proxy = await listen(t, http.createServer((req, res) => b.forward(req, res, target, false)));
  const res = await request(t, proxy, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(res.headers['content-encoding'], 'gzip', 'upstream encoding is untouched');
  assert.equal(Number(res.headers['content-length']), gzipped.length, 'no re-encoding, no chunking');
  assert.equal(zlib.gunzipSync(await body(res)).toString('utf8'), html, 'no transport script was injected');
});

test('a 4000 close from the app reaches the browser client intact', { timeout: 8000 }, async t => {
  // mobile_ui.js decides "DSH reconnected on its own" by close code 4000. That
  // only works if the transparent upgrade proxy forwards the close frame's code
  // and reason unchanged, so assert it with a real WebSocket client.
  const { createHash } = require('node:crypto');
  const upstream = http.createServer();
  upstream.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const reason = Buffer.from('reconnect requested');
    const payload = Buffer.alloc(2 + reason.length);
    payload.writeUInt16BE(4000, 0);
    reason.copy(payload, 2);
    socket.write(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
    // The WHATWG client fires close only after the TCP connection is gone.
    setTimeout(() => socket.end(), 150);
  });
  const target = await listen(t, upstream);
  const b = bridge();
  const proxyServer = http.createServer();
  proxyServer.on('upgrade', (req, socket, head) => b.proxyUpgrade(req, socket, head, target));
  const proxy = await listen(t, proxyServer);

  const ws = new WebSocket('ws://127.0.0.1:' + proxy + '/api/remote.mux');
  t.after(() => { try { ws.close(); } catch {} });
  const closed = await new Promise((resolve, reject) => {
    ws.onclose = (event) => resolve({ code: event.code, reason: event.reason });
    ws.onerror = () => reject(new Error('websocket error'));
    setTimeout(() => reject(new Error('no close within 5s')), 5000).unref();
  });
  assert.equal(closed.code, 4000, 'close code survives the proxy');
  assert.equal(closed.reason, 'reconnect requested', 'close reason survives the proxy');
});

test('page errors from the phone are collected into a diag log', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-diag-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const b = bridge({ DSH_HOME: home });
  const proxy = await listen(t, vm.runInContext('http.createServer(handlePhoneRequest)', b));

  const payload = JSON.stringify({ kind: 'error', detail: { msg: 'client-modules boom' }, t: 1 });
  const res = await request(t, proxy, {
    method: 'POST', path: '/__dsh/diag', body: payload,
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(res.statusCode, 204);

  const file = path.join(home, 'logs/phone-page-diag.jsonl');
  assert.ok(fs.existsSync(file), 'diag log written under DSH_HOME');
  assert.match(fs.readFileSync(file, 'utf8'), /client-modules boom/);

  // The collector itself must be served to the page.
  const script = await request(t, proxy, { path: '/__dsh/diag.js' });
  assert.equal(script.statusCode, 200);
  assert.match((await body(script)).toString('utf8'), /unhandledrejection/);
});
