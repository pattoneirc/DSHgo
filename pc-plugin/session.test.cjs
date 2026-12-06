// Run with: node --test session.test.cjs
//
// Regression cover for the sandboxed-iframe login loop (issue #12): a request
// that can never carry the SameSite=Lax login cookie must be proxied with the
// bridge's own session instead of being answered with another 303.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { once } = require('node:events');

function bridge(env = {}) {
  const file = path.join(__dirname, 'bridge/dsh-phone-proxy.cjs');
  const full = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const boundary = '\nhttp\n  .createServer';
  assert.ok(full.includes(boundary), 'test must exclude all production listener startup');
  const source = full.split(boundary)[0];
  const context = vm.createContext({
    require: require('node:module').createRequire(file), console, Buffer, setTimeout, clearTimeout,
    setInterval, clearInterval, URL, __dirname: path.dirname(file),
    process: { env: { ...env }, argv: [], on() {} },
  });
  vm.runInContext(source, context);
  return context;
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections?.(); server.close(); });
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
  return Buffer.concat(chunks).toString('utf8');
}

// The bridge prepends its upload transport to every text/html document; these
// tests are about which request reached the app, not about that injection.
const strip = (text) => text
  .replace('<script src="/__dsh/polyfill.js"></script>', '')
  .replace('<script src="/__dsh/diag.js"></script>', '')
  .replace('<script src="/__dsh/transport.js"></script>', '');

// Upstream app: only answers 200 to a request carrying the accepted cookie.
// `seen` records exactly which cookie arrived, so a test can prove the bridge
// substituted its own session and not the client's (absent) one.
async function appServer(t, { accepted = ['dsh-auth-good=1'], seen = [] } = {}) {
  return listen(t, http.createServer((req, res) => {
    const cookie = String(req.headers.cookie || '');
    seen.push({ url: req.url, cookie });
    const ok = accepted.some((value) => cookie.split(/;\s*/).includes(value));
    if (!ok) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unauthorized' }));
    }
    res.writeHead(200, { 'content-type': req.url.startsWith('/api/') ? 'application/json' : 'text/html; charset=utf-8' });
    res.end('served:' + req.url);
  }));
}

function proxyServer(b, appPort) {
  vm.runInContext('appPort = ' + appPort + ';', b);
  vm.runInContext('discoverAppPort = async () => ' + appPort + ';', b);
  return vm.runInContext('http.createServer(handlePhoneRequest)', b);
}

test('a sandboxed iframe document is proxied with the bridge session, never redirected', async t => {
  const seen = [];
  const app = await appServer(t, { seen });
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const res = await request(t, proxy, {
    path: '/wallpaper-engine/scene-files/tok/index.html',
    headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site', accept: 'text/html' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(strip(await body(res)), 'served:/wallpaper-engine/scene-files/tok/index.html');
  assert.equal(seen.length, 1);
  assert.match(seen[0].cookie, /dsh-auth-good=1/);

  // The point of the fix: asking again is a request, not another redirect.
  const again = await request(t, proxy, {
    path: '/wallpaper-engine/scene-files/tok/app.js',
    headers: { 'sec-fetch-dest': 'script', 'sec-fetch-site': 'cross-site', accept: '*/*' },
  });
  assert.equal(again.statusCode, 200);
  assert.equal(strip(await body(again)), 'served:/wallpaper-engine/scene-files/tok/app.js');
});

test('a top-level navigation still receives the login cookie via 303', async t => {
  const app = await appServer(t);
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const res = await request(t, proxy, {
    path: '/',
    headers: { 'sec-fetch-dest': 'document', 'sec-fetch-site': 'none', accept: 'text/html' },
  });
  assert.equal(res.statusCode, 303);
  assert.match(String(res.headers['set-cookie']), /^dsh-auth-good=1/);
  assert.match(String(res.headers['set-cookie']), /SameSite=Lax/);
  assert.equal(res.headers.location, '/');
});

test('the login redirect re-issues the exact URL instead of truncating to a directory', async t => {
  const app = await appServer(t);
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const res = await request(t, proxy, {
    path: '/wallpaper-engine/scene-files/tok/index.html?dpr=2',
    headers: { 'sec-fetch-dest': 'document', accept: 'text/html' },
  });
  assert.equal(res.statusCode, 303);
  assert.equal(res.headers.location, '/wallpaper-engine/scene-files/tok/index.html?dpr=2');
});

test('a WebView without Sec-Fetch-* falls back to the Accept header', async t => {
  const app = await appServer(t);
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const navigation = await request(t, proxy, { path: '/', headers: { accept: 'text/html,application/xhtml+xml' } });
  assert.equal(navigation.statusCode, 303);

  const resource = await request(t, proxy, { path: '/api/features', headers: { accept: '*/*' } });
  assert.equal(resource.statusCode, 200);
  assert.equal(strip(await body(resource)), 'served:/api/features');
});

test('a command from an opaque origin is proxied instead of answered with 401', async t => {
  const seen = [];
  const app = await appServer(t, { seen });
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const res = await request(t, proxy, {
    method: 'POST', path: '/api/command', body: '{"run":1}',
    headers: { 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
  });
  assert.equal(res.statusCode, 200);
  assert.match(seen[0].cookie, /dsh-auth-good=1/);
});

test('an expired bridge session is re-minted exactly once', async t => {
  const seen = [];
  const app = await appServer(t, { accepted: ['dsh-auth-fresh=1'], seen });
  const b = bridge();
  // First mint is stale, the second is what the app accepts.
  vm.runInContext('let mints = 0; mintCookie = async () => (++mints === 1 ? "dsh-auth-stale=1" : "dsh-auth-fresh=1");', b);
  const proxy = await listen(t, proxyServer(b, app));

  const res = await request(t, proxy, { path: '/api/features', headers: { 'sec-fetch-dest': 'empty' } });
  assert.equal(res.statusCode, 200);
  assert.equal(strip(await body(res)), 'served:/api/features');
  assert.equal(seen.length, 2, 'one rejected attempt, one retry');
  assert.equal(vm.runInContext('mints', b), 2, 'a rejected session is never re-minted in a loop');
});

test('DSH_PHONE_SESSION_FALLBACK=0 restores the strict redirect-only behaviour', async t => {
  const app = await appServer(t);
  const b = bridge({ DSH_PHONE_SESSION_FALLBACK: '0' });
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  const proxy = await listen(t, proxyServer(b, app));

  const iframe = await request(t, proxy, {
    path: '/plugin/page.html',
    headers: { 'sec-fetch-dest': 'iframe', accept: 'text/html' },
  });
  assert.equal(iframe.statusCode, 303);

  const post = await request(t, proxy, {
    method: 'POST', path: '/api/command', body: '{}',
    headers: { 'sec-fetch-dest': 'empty', 'content-type': 'application/json' },
  });
  assert.equal(post.statusCode, 401);
});

test('a stale document cookie is re-issued instead of surfacing dsh 401 text', async t => {
  const app = http.createServer((req, res) => {
    const cookie = String(req.headers.cookie || '');
    const good = /dsh-auth-good=1/.test(cookie);
    if (!good) {
      res.writeHead(401, { 'content-type': 'text/plain' });
      return res.end('dsh web authentication required; reopen the URL printed by dsh web.');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><body>workbench</body>');
  });
  const appPort = await listen(t, app);
  const b = bridge();
  vm.runInContext('mintCookie = async () => "dsh-auth-good=1";', b);
  vm.runInContext('appPort = ' + appPort + ';', b);
  vm.runInContext('discoverAppPort = async () => ' + appPort + ';', b);
  const proxy = await listen(t, vm.runInContext('http.createServer(handlePhoneRequest)', b));

  // The phone still carries a cookie from an older workbench: dsh answers 401.
  const stale = await request(t, proxy, {
    path: '/',
    headers: { cookie: 'dsh-auth-stale=1', 'sec-fetch-dest': 'document', accept: 'text/html' },
  });
  assert.equal(stale.statusCode, 303, 'a rejected document cookie bounces through autoLogin');
  const setCookie = [].concat(stale.headers['set-cookie'] || []).join(' | ');
  assert.match(setCookie, /dsh-auth-good=1/, 'a fresh cookie is issued');
  assert.match(setCookie, /dsh-phone-auth=1/, 'the bounce marker is set');

  // Second attempt carries the marker: the 401 is passed through, never looped.
  const again = await request(t, proxy, {
    path: '/',
    headers: { cookie: 'dsh-auth-stale=1; dsh-phone-auth=1', 'sec-fetch-dest': 'document', accept: 'text/html' },
  });
  assert.equal(again.statusCode, 401);
  assert.match(await body(again), /authentication required/);
});
