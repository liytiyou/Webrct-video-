/* 全局配置：所有服务地址都基于当前页面 host，便于本机/局域网切换 */
(function () {
  const q = new URLSearchParams(location.search);
  const host = location.hostname || '127.0.0.1';
  const isHttps = location.protocol === 'https:';
  const proto = isHttps ? 'https:' : 'http:';
  // HTTPS 下 API 与弱网网关走独立的 TLS 端口，避免混合内容被浏览器拦截。
  const apiPort = q.get('apiPort') || (isHttps ? '11986' : '11985');
  const rtcPort = q.get('rtcPort') || apiPort;
  const netemPort = q.get('netemPort') || '19900';
  const apiBase = proto + '//' + host + ':' + apiPort;

  // 弱网网关控制口是 HTTP，HTTPS 页面直接访问会被浏览器按混合内容拦截。
  // 因此 HTTPS 下统一走 SRS 的 /api/v1/netem 反向代理（由服务端转发到本机 19900），
  // HTTP 下仍然直连网关，便于对照排查。
  function netemUrl(p) {
    if (isHttps && !q.get('netemPort')) return apiBase + '/api/v1/netem' + p;
    return proto + '//' + host + ':' + netemPort + '/api' + p;
  }

  // 使用模式：user = 普通会议（默认），lab = 开发者实验室。
  // 优先级：URL 参数（?mode=lab / ?lab=1 / ?mode=user）> /lab/ 路径 > 上次选择。
  // 刷新时参数保留在地址栏、lab 页面保留在路径上，因此模式不会丢。
  function resolveMode() {
    const forced = q.get('mode') || (q.get('lab') === '1' ? 'lab' : null);
    if (forced === 'lab' || forced === 'user') {
      try { localStorage.setItem('meet.mode', forced); } catch (e) {}
      return forced;
    }
    if (/^\/lab(\/|$)/.test(location.pathname)) return 'lab';
    try {
      if (localStorage.getItem('meet.mode') === 'lab') return 'lab';
    } catch (e) {}
    return 'user';
  }
  const mode = resolveMode();

  window.MEET = {
    apiBase: apiBase,
    // SRS 8 的 WHIP / WHEP 注册在 HTTP API 端口上（不是静态站点端口）。
    rtcBase: proto + '//' + host + ':' + rtcPort,
    netemUrl: netemUrl,
    app: 'rtc',
    defaultRoom: 'demo',
    rtcUdpPort: 18000,
    netemUdpPort: 19000,
    defaultMaxBitrate: 2500000,
    mode: mode,
    isLab: mode === 'lab',
    version: '1.0.0',
  };
})();
