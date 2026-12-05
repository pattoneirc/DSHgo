#!/usr/bin/env node
// Optional, manual verification of the bridge against a REAL dsh instance.
// Not part of `node --test` (it needs a running `dsh web`).
//
//   dsh --profile web --no-open --port 18443 > dsh-web.log 2>&1
//   node verify-real-dsh.cjs 18443 dsh-web.log
//
// Checks, in order:
//   1. a top-level navigation gets the 303 login redirect with a Lax cookie
//   2. the same request with that cookie returns the real workbench HTML with
//      the upload transport injected
//   3. a /plugins/?? combo is served as JavaScript, not as the SPA fallback
//   4. /api/remote.mux upgrades and stays open while the client answers pings
//      (dsh terminates a silent socket after two 2s ping intervals, so a client
//      that never pongs proves nothing)
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const appPort = Number(process.argv[2] || 18443);
const cliLog = process.argv[3] || 'dsh-web.log';
const bridgePort = Number(process.env.DSH_PHONE_PORT || 18125);
const holdMs = Number(process.env.HOLD_MS || 15000);
const bridgeBin = require('node:path').join(__dirname, 'bridge/dsh-phone-proxy.cjs');

const bridge = spawn(process.execPath, [bridgeBin, String(appPort)], {
  stdio: 'ignore',
  windowsHide: true,
  env: { ...process.env, DSH_PHONE_PORT: String(bridgePort), DSH_PHONE_CLI_PORT: String(appPort), DSH_PHONE_CLI_LOG: cliLog },
});

function get(path, headers) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: bridgePort, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.setTimeout(30000, () => request.destroy(new Error('timeout')));
    request.end();
  });
}

function masked(opcode, payload) {
  const mask = Buffer.from([0xa1, 0xb2, 0xc3, 0xd4]);
  const header = payload.length < 126
    ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
    : Buffer.from([0x80 | opcode, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  const body = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) body[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, body]);
}

function holdMux(cookie, ms) {
  return new Promise((resolve) => {
    const socket = net.connect(bridgePort, '127.0.0.1');
    const started = Date.now();
    let head = '';
    let upgraded = false;
    let buffer = Buffer.alloc(0);
    const seen = { ping: 0, pong: 0, text: 0, close: 0, other: 0 };
    let closeInfo = null;
    const finish = (reason) => resolve({ upgraded, reason, ms: Date.now() - started, seen, closeInfo });

    socket.on('error', (e) => finish('error:' + e.message));
    socket.on('close', () => finish(closeInfo ? 'server-close' : 'tcp-close'));
    socket.on('data', (chunk) => {
      if (!upgraded) {
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        upgraded = /^HTTP\/1\.1 101/.test(head);
        buffer = Buffer.from(head.slice(end + 4), 'latin1');
        head = '';
      } else {
        buffer = Buffer.concat([buffer, chunk]);
      }
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0] & 0x0f;
        let length = buffer[1] & 0x7f;
        let offset = 2;
        if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
        else if (length === 127) { if (buffer.length < 10) return; length = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        if (buffer[1] & 0x80) offset += 4; // server frames are unmasked; tolerate either
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 0x9) { seen.ping++; socket.write(masked(0xa, Buffer.from(payload))); }
        else if (opcode === 0xa) seen.pong++;
        else if (opcode === 0x1) seen.text++;
        else if (opcode === 0x8) {
          seen.close++;
          closeInfo = { code: payload.length >= 2 ? payload.readUInt16BE(0) : null, reason: payload.subarray(2).toString() };
          return finish('server-close');
        } else seen.other++;
      }
    });
    socket.on('connect', () => socket.write(
      'GET /api/remote.mux HTTP/1.1\r\nHost: 127.0.0.1:' + bridgePort + '\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n' +
      'Cookie: ' + cookie + '\r\n\r\n'));
    setTimeout(() => { try { socket.destroy(); } catch {} finish('held'); }, ms);
  });
}

(async () => {
  await new Promise((resolve) => setTimeout(resolve, 1500));
  let failures = 0;
  const report = (ok, label, detail) => {
    if (!ok) failures++;
    console.log((ok ? 'ok   ' : 'FAIL ') + label + (detail ? '  ' + detail : ''));
  };

  const nav = await get('/', { accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'document' });
  const cookie = (String(nav.headers['set-cookie'] || '').match(/^(dsh-auth-[^=]+=[^;]+)/) || [])[1] || '';
  report(nav.status === 303 && cookie && /SameSite=Lax/i.test(String(nav.headers['set-cookie'])),
    'top-level navigation gets the 303 login redirect', 'status=' + nav.status);

  const page = await get('/', { accept: 'text/html', cookie });
  const html = page.body.toString('utf8');
  report(page.status === 200 && html.includes('__dsh/transport.js'),
    'workbench HTML is served with the transport injected', 'bytes=' + page.body.length);

  const combo = html.match(/\/plugins\/\?\?[^"']+/);
  if (combo) {
    const js = await get(combo[0].replace(/&amp;/g, '&'), { cookie, accept: '*/*' });
    const head = js.body.toString('utf8', 0, 40);
    report(js.status === 200 && !/^<!doctype|^<html/i.test(head),
      'plugin combo is served as JavaScript', 'status=' + js.status + ' type=' + js.headers['content-type']);
  } else {
    console.log('skip  no /plugins/?? combo in this profile\'s HTML');
  }

  const mux = await holdMux(cookie, holdMs);
  report(mux.upgraded && mux.reason === 'held',
    'mux upgrades and survives ' + holdMs + 'ms of keepalive', JSON.stringify(mux));

  bridge.kill();
  process.exit(failures ? 1 : 0);
})();
