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
  });
})();
