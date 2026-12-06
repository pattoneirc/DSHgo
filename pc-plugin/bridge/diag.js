// Injected into every workbench page before DSH boots.
//
// The phone's WebView gives no console access: when a client module fails to
// load or throws, the page silently degrades (for example the file-resource
// provider never registers and every image preview reads "文件资源服务不可用").
// This collector posts a bounded stream of page errors to the bridge, which
// appends them to $DSH_HOME/logs/phone-page-diag.jsonl so they can be read from
// the PC.
(function () {
  var MAX = 400;
  var sent = 0;
  var seen = Object.create(null);
  function post(kind, detail) {
    if (sent >= MAX) return;
    sent++;
    var key = kind + ':' + (detail && (detail.msg || detail.src || detail.text) || '');
    if (seen[key]) return;
    seen[key] = 1;
    try {
      var body = JSON.stringify({ kind: kind, detail: detail, t: Date.now(), url: location.href });
      if (navigator.sendBeacon) navigator.sendBeacon('/__dsh/diag', body);
      else fetch('/__dsh/diag', { method: 'POST', body: body, keepalive: true }).catch(function () {});
    } catch (e) {}
  }
  function clip(value, limit) {
    var text = String(value === undefined ? '' : value);
    return text.length > limit ? text.slice(0, limit) : text;
  }

  // The workbench client needs Array.prototype.toSorted (Chromium 110),
  // Object.groupBy (117) and Promise.withResolvers (119). Below that a plugin's
  // apply() throws and React's slot boundary swallows it, so the page silently
  // loses whole panels; say so instead of letting the user guess.
  var MIN_CHROMIUM = 120;
  function chromiumMajor() {
    var match = /Chrome\/(\d+)/.exec(navigator.userAgent || '');
    return match === null ? 0 : parseInt(match[1], 10);
  }
  function warnOldChromium() {
    var version = chromiumMajor();
    post('version', { chromium: version, minimum: MIN_CHROMIUM });
    if (version === 0 || version >= MIN_CHROMIUM) return;
    try {
      if (sessionStorage.getItem('dsh-webview-warned') === '1') return;
      var bar = document.createElement('div');
      bar.setAttribute('data-dsh-webview-warning', '');
      bar.setAttribute('role', 'status');
      bar.style.cssText = 'position:fixed;left:0;right:0;top:0;z-index:2147483647;'
        + 'padding:10px 44px 10px 12px;font:13px/1.5 system-ui,-apple-system,sans-serif;'
        + 'color:#fff;background:#8a4b00;box-shadow:0 2px 10px #0006;';
      bar.textContent = '当前 WebView 内核 Chromium ' + version + '，低于 DSHgo 要求的 '
        + MIN_CHROMIUM + '，界面可能缺少内容。请更新「Android System WebView」后重新打开。';
      var close = document.createElement('button');
      close.type = 'button';
      close.textContent = '×';
      close.setAttribute('aria-label', '关闭提示');
      close.style.cssText = 'position:absolute;right:4px;top:2px;background:transparent;border:0;'
        + 'color:#fff;font-size:20px;line-height:1;padding:6px 10px;';
      close.onclick = function () {
        try { sessionStorage.setItem('dsh-webview-warned', '1'); } catch (e) {}
        if (bar.parentNode) bar.parentNode.removeChild(bar);
      };
      bar.appendChild(close);
      document.body.appendChild(bar);
    } catch (e) {}
  }

  addEventListener('error', function (event) {
    var target = event.target;
    if (target && target !== window && target.tagName) {
      if (target.tagName === 'SCRIPT' || target.tagName === 'LINK' || target.tagName === 'IMG') {
        post('resource', { tag: target.tagName, src: clip(target.src || target.href, 300) });
        return;
      }
    }
    post('error', {
      msg: clip(event.message, 500),
      src: clip(event.filename, 300),
      line: event.lineno,
      col: event.colno,
      stack: clip(event.error && event.error.stack, 1500),
    });
  }, true);

  addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    post('rejection', {
      reason: clip(reason && (reason.stack || reason.message || reason), 1500),
    });
  });

  // Which request made the workbench report "电脑工作台服务异常"? The client
  // classifies a recent 5xx as a server fault, so name the URL instead of leaving
  // a vague status behind.
  if (typeof window.fetch === 'function' && !window.__dshDiagFetch) {
    window.__dshDiagFetch = true;
    var originalFetch = window.fetch;
    window.fetch = function () {
      var request = arguments[0];
      var promise = originalFetch.apply(this, arguments);
      try {
        promise.then(function (response) {
          if (response && response.status >= 500) {
            post('http', {
              status: response.status,
              url: clip((response.url || (request && request.url) || String(request)), 300),
            });
          }
          return response;
        }, function () {});
      } catch (e) {}
      return promise;
    };
  }

  ['error', 'warn'].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) {
          var value = arguments[i];
          parts.push(typeof value === 'string' ? value : (value && value.stack) || (function () {
            try { return JSON.stringify(value); } catch (e) { return String(value); }
          })());
        }
        post('console', { level: level, text: clip(parts.join(' '), 1500) });
      } catch (e) {}
      return original.apply(this, arguments);
    };
  });

  addEventListener('load', function () {
    post('page', {
      readyState: document.readyState,
      scripts: document.scripts.length,
      boot: typeof window.__DSH_BOOT__ !== 'undefined',
      ua: clip(navigator.userAgent, 200),
    });
    warnOldChromium();
    var lastBody = '';
    var bodyTicks = 0;
    var bodyTimer = setInterval(function () {
      if (++bodyTicks > 240) { clearInterval(bodyTimer); return; }
      try {
        var text = (document.body && document.body.innerText || '').replace(/\s+/g, ' ').trim();
        // Report only when the visible text changes meaningfully.
        var head = text.slice(0, 200);
        if (head === lastBody) return;
        lastBody = head;
        post('body', { length: text.length, sample: clip(text, 1200) });
      } catch (e) {}
    }, 5000);
    // The document preview reports "文件资源服务不可用" when the resource
    // address resolved to no provider. Its frame carries both the state and the
    // address, which is the only place the client reveals what it asked for.
    var lastPreview = '';
    var ticks = 0;
    var timer = setInterval(function () {
      if (++ticks > 900) { clearInterval(timer); return; }
      try {
        var node = document.querySelector('[data-textpreview-state]');
        if (!node) return;
        var state = node.getAttribute('data-textpreview-state');
        var url = node.getAttribute('data-textpreview-url') || '';
        var key = state + '|' + url;
        if (key === lastPreview) return;
        lastPreview = key;
        post('preview', { state: state, url: clip(url, 400) });
      } catch (e) {}
    }, 2000);
  });
})();
