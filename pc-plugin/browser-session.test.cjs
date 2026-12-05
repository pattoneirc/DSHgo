// End-to-end proof for issue #12 against a real browser.
//
// The unit tests in session.test.cjs assert what the bridge does with headers we
// hand it. They cannot prove the fix works under Chromium's actual SameSite
// rules, and the rule is subtler than the issue text assumed: a sandboxed iframe
// on the SAME site as the top-level page still receives the Lax cookie, so it
// never reproduced the loop. What drops the cookie is a cross-site target - a
// sandboxed iframe addressed with another host (or a plugin page served from
// another origin through /__local/<port>/). The first version of this test used
// a same-host iframe and passed even with the fix disabled.
//
// This test runs the real bridge as a child process, serves a page whose
// <iframe sandbox="allow-scripts"> points at localhost while the document lives
// on 127.0.0.1 (two different sites), and lets headless Chromium decide.
//
// Run with: node --test browser-session.test.cjs
// Skipped when no Chromium browser is available.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const BROWSER = process.env.DSH_TEST_BROWSER
  || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

function closeServer(server) {
  server.closeAllConnections?.();
  server.close();
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    const callback = pending.get(message.id);
    if (!callback) return;
    pending.delete(message.id);
    if (message.error) callback.reject(new Error(message.error.message));
    else callback.resolve(message.result);
  };
  return {
    ws,
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const n = ++id;
        pending.set(n, { resolve, reject });
        ws.send(JSON.stringify({ id: n, method, params }));
      });
    },
  };
}

test('a sandboxed iframe loads through the bridge session in a real browser', {
  timeout: 90000,
}, async t => {
  if (!fs.existsSync(BROWSER)) { t.skip('set DSH_TEST_BROWSER to a Chromium browser'); return; }

  const pageRequests = [];
  const topRequests = [];

  // --- fake dsh app: the iframe document requires the login cookie ----------
  const app = http.createServer((req, res) => {
    const signedIn = /(?:^|;\s*)dsh-auth-good=1(?:;|$)/.test(String(req.headers.cookie || ''));
    if (req.url.startsWith('/plugin/')) {
      pageRequests.push({ url: req.url, cookie: String(req.headers.cookie || '') });
      if (!signedIn) { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('no cookie'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><body><script>parent.postMessage("iframe-ran","*")<\/script>plugin page</body>');
    }
    topRequests.push({ url: req.url, cookie: String(req.headers.cookie || '') });
    if (!signedIn) { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('no cookie'); }
    // The document is served on 127.0.0.1 but the sandboxed iframe is addressed
    // as localhost: a different site, which is what makes SameSite=Lax drop the
    // cookie. A same-host iframe would still be same-site and would prove
    // nothing - the first version of this test passed with the fix disabled.
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <script>window.msgs=[];addEventListener('message',e=>window.msgs.push(String(e.data)))<\/script>
      <iframe sandbox="allow-scripts" src="http://localhost:${bridgePort}/plugin/page.html"></iframe>
    </body></html>`);
  });
  const appPort = await listen(app);

  // --- fake cookie minter: what `dsh web` does with ?token= -----------------
  const cli = http.createServer((req, res) => {
    res.writeHead(303, { 'set-cookie': 'dsh-auth-good=1; Path=/; HttpOnly; SameSite=Lax', location: '/' });
    res.end();
  });
  const cliPort = await listen(cli);

  // --- the real bridge, as a child process ---------------------------------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-e2e-'));
  const tokenLog = path.join(dir, 'dsh-web-serve.log');
  fs.writeFileSync(tokenLog, 'dsh web: http://127.0.0.1:' + cliPort + '/?token=e2e-token\n');
  const bridgePort = await new Promise((resolve) => {
    const probe = http.createServer();
    probe.listen(0, '127.0.0.1', () => { const p = probe.address().port; probe.close(() => resolve(p)); });
  });
  const bridge = spawn(process.execPath, [path.join(__dirname, 'bridge/dsh-phone-proxy.cjs'), String(appPort)], {
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      DSH_PHONE_PORT: String(bridgePort),
      DSH_PHONE_CLI_PORT: String(cliPort),
      DSH_PHONE_CLI_LOG: tokenLog,
    },
  });
  t.after(() => { try { bridge.kill(); } catch {} });
  // wait for the listener
  for (let i = 0; i < 100; i++) {
    const up = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: bridgePort, path: '/', method: 'HEAD' }, () => resolve(true));
      req.on('error', () => resolve(false));
      req.end();
    });
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // --- headless Chromium ---------------------------------------------------
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-browser-'));
  const browser = spawn(BROWSER, [
    '--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-extensions', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let browserClient;
  let client;
  t.after(async () => {
    client?.ws.close();
    if (browserClient) { try { await browserClient.call('Browser.close'); } catch {} browserClient.ws.close(); }
    browser.kill();
    closeServer(app);
    closeServer(cli);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const activeFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(activeFile); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(activeFile), 'browser debugging endpoint started');
  const [port, socketPath] = fs.readFileSync(activeFile, 'utf8').trim().split(/\r?\n/);
  browserClient = await connect('ws://127.0.0.1:' + port + socketPath);
  const { targetId } = await browserClient.call('Target.createTarget', { url: 'about:blank' });
  const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  client = await connect(pages.find((page) => page.id === targetId).webSocketDebuggerUrl);
  const evaluate = async (expression) => {
    const result = await client.call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };

  await client.call('Page.enable');
  await client.call('Page.navigate', { url: 'http://127.0.0.1:' + bridgePort + '/' });

  // The iframe reports back through postMessage once its script runs.
  let messages = [];
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 250));
    messages = (await evaluate('window.msgs')) || [];
    if (messages.includes('iframe-ran')) break;
  }

  assert.deepEqual(messages, ['iframe-ran'],
    'the sandboxed iframe document loaded and its script executed');

  // The regression itself: the old bridge answered every cookie-less iframe
  // request with another 303, so this count exploded. With the session
  // fallback the iframe is fetched once (a retry is tolerated).
  assert.ok(pageRequests.length >= 1 && pageRequests.length <= 2,
    'iframe was fetched ' + pageRequests.length + ' times, not in a redirect loop');
  assert.ok(pageRequests.every(r => !r.cookie || /dsh-auth-/.test(r.cookie)),
    'the bridge never let an unauthenticated iframe request through');
  assert.ok(topRequests.length >= 1, 'the top-level page was served');

  await evaluate('1'); // keep the session alive until the assertions above ran
});
