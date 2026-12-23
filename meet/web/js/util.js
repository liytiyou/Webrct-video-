/* 通用工具：格式化、DOM、请求、随机名 */
(function () {
  const MU = {};

  MU.$ = (sel, root) => (root || document).querySelector(sel);
  MU.$$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  MU.el = function (tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  };

  MU.clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  MU.sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  MU.fmtKbps = function (v) {
    if (!isFinite(v) || v <= 0) return '0 kbps';
    if (v >= 1000) return (v / 1000).toFixed(2) + ' Mbps';
    return Math.round(v) + ' kbps';
  };

  MU.fmtMs = (v) => (!isFinite(v) || v <= 0 ? '--' : Math.round(v) + ' ms');

  MU.fmtPct = (v) => (!isFinite(v) ? '--' : (v < 1 ? v.toFixed(2) : v.toFixed(1)) + '%');

  MU.fmtBytes = function (n) {
    if (!n) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) {
      n /= 1024;
      i++;
    }
    return n.toFixed(i ? 1 : 0) + ' ' + u[i];
  };

  MU.fmtDuration = function (sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return (h ? h + 'h ' : '') + (m ? m + 'm ' : '') + s + 's';
  };

  MU.sanitizeName = function (s) {
    const v = (s || '').trim().replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-+|-+$/g, '');
    return v.slice(0, 20) || 'guest';
  };

  MU.rand4 = () => Math.random().toString(36).slice(2, 6);

  MU.fetchJson = async function (url, opts) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), (opts && opts.timeout) || 5000);
    try {
      const res = await fetch(url, Object.assign({ cache: 'no-store', signal: ctl.signal }, opts || {}));
      if (!res.ok) {
        const err = new Error('HTTP ' + res.status);
        // 保留状态码，调用方据此区分“被移出房间”（403）与普通网络错误。
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  };

  MU.escapeHtml = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  };

  MU.timeText = function (d) {
    d = d || new Date();
    return d.toTimeString().slice(0, 8);
  };

  MU.isLocalHost = function () {
    const h = location.hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '';
  };

  // 弱网网关对外暴露的 UDP 地址（SRS 的 eip 参数必须是 IP，Firefox 不接受域名）
  MU.netemEip = function (port) {
    const h = location.hostname;
    const ip = !h || h === 'localhost' ? '127.0.0.1' : h;
    return ip + ':' + (port || 19000);
  };

  window.MU = MU;
})();
