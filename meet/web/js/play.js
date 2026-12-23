/* HLS 直播 / 多码率 / DVR / VOD 回放 */
(function () {
  const q = new URLSearchParams(location.search);
  const $ = MU.$;
  const video = $('#video');

  const state = {
    kind: '', // live | vod | dvr
    app: '',
    stream: '',
    variant: '', // '' | sd | ld
    title: '',
    hls: null,
    statsTimer: null,
    retry: 0,
    levels: [],
    ready: false, // 清单已解析成功
    loadTimer: null, // 加载看门狗
  };

  const LIVE_VARIANTS = [
    { key: '', label: '原画' },
    { key: 'sd', label: '标清 700k' },
    { key: 'ld', label: '流畅 300k' },
  ];

  function cleanApp(v) {
    return String(v || '').trim().replace(/[^\w/-]/g, '').replace(/^\/+|\/+$/g, '');
  }

  function cleanToken(v) {
    return String(v || '').trim().replace(/[^\w.-]/g, '');
  }

  function liveUrl(app, stream, variant) {
    const suffix = variant === 'sd' ? '_sd' : variant === 'ld' ? '_ld' : '';
    return '/hls/' + app + '/' + stream + suffix + '.m3u8';
  }

  function setBadge(text, cls) {
    $('#mediaBadge').textContent = text;
    $('#mediaBadge').className = 'badge ' + (cls || 'muted');
    const pb = $('#playerBadge');
    pb.innerHTML = '<span class="badge ' + (cls || 'muted') + '">' + MU.escapeHtml(text) + '</span>';
  }

  function setEmpty(text) {
    const el = $('#playerEmpty');
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }

  function setMeta(title, type) {
    $('#metaTitle').textContent = title || '未播放';
    $('#metaType').textContent = type || '--';
    $('#metaType').className = 'qbadge ' + (type === 'LIVE' ? 'good' : type === 'VOD' ? 'ok' : 'muted');
  }

  function destroy() {
    clearInterval(state.statsTimer);
    state.statsTimer = null;
    clearTimeout(state.loadTimer);
    state.loadTimer = null;
    state.ready = false;
    if (state.hls) {
      try {
        state.hls.destroy();
      } catch (e) {}
      state.hls = null;
    }
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch (e) {}
    state.levels = [];
  }

  function syncUrl() {
    const u = new URL(location.href);
    ['app', 'stream', 'variant', 'master', 'title', 'dvr'].forEach((k) => u.searchParams.delete(k));
    if (state.kind === 'live') {
      u.searchParams.set('app', state.app);
      u.searchParams.set('stream', state.stream);
      if (state.variant) u.searchParams.set('variant', state.variant);
    }
    history.replaceState(null, '', u.toString());
  }

  function renderLiveTabs() {
    const wrap = $('#variantTabs');
    wrap.innerHTML = '';
    LIVE_VARIANTS.forEach((v) => {
      const btn = MU.el('button', 'ghost' + (state.variant === v.key ? ' active' : ''), v.label);
      btn.addEventListener('click', () => playLive(state.app, state.stream, v.key));
      wrap.appendChild(btn);
    });
  }

  function renderVodTabs() {
    const wrap = $('#variantTabs');
    wrap.innerHTML = '';
    if (!state.levels.length) return;
    const auto = MU.el('button', 'ghost active', '自动');
    auto.addEventListener('click', () => {
      if (!state.hls) return;
      state.hls.currentLevel = -1;
      renderVodTabs();
    });
    wrap.appendChild(auto);
    state.levels.forEach((lv, i) => {
      const label = (lv.height ? lv.height + 'p' : '档位 ' + (i + 1)) + ' · ' + Math.round((lv.bitrate || 0) / 1000) + 'k';
      const btn = MU.el('button', 'ghost' + (state.hls && state.hls.currentLevel === i ? ' active' : ''), label);
      btn.addEventListener('click', () => {
        if (!state.hls) return;
        state.hls.currentLevel = i;
        renderVodTabs();
      });
      wrap.appendChild(btn);
    });
  }

  function attachHls(url, opts) {
    destroy();
    setEmpty('正在加载 HLS…');
    state.retry = 0;
    state.ready = false;
    // 源地址 404 / 直播还没开始时，hls.js 会静默重试或停在空白状态。
    // 12s 还没解析出清单就直接提示“流不可用”，避免用户对着黑屏猜。
    state.loadTimer = setTimeout(() => {
      if (state.ready || !state.hls) return;
      setEmpty('播放失败：流未就绪（可能尚未开始、已结束或地址有误）');
      setBadge('加载失败', 'bad');
    }, 12000);

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        lowLatencyMode: true,
        liveSyncDurationCount: 2,
        maxBufferLength: 14,
        backBufferLength: 20,
        enableWorker: true,
      });
      state.hls = hls;
      hls.loadSource(url);
      hls.attachMedia(video);

      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        state.ready = true;
        clearTimeout(state.loadTimer);
        state.loadTimer = null;
        state.levels = hls.levels || [];
        setEmpty('');
        video.play().catch(() => {});
        if (state.kind === 'live') renderLiveTabs();
        else renderVodTabs();
        startStats();
      });
      hls.on(window.Hls.Events.LEVEL_SWITCHED, () => {
        updateStats();
        if (state.kind === 'vod') renderVodTabs();
      });
      hls.on(window.Hls.Events.ERROR, (evt, data) => {
        if (!data || !data.fatal) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && state.retry < 3) {
          state.retry++;
          setEmpty('加载失败，' + (state.retry * 2) + 's 后第 ' + state.retry + ' 次重试（' + (data.details || 'network') + '）');
          setTimeout(() => {
            // 期间可能已经切到别的流：只允许原实例继续重试
            if (state.hls !== hls) return;
            try {
              hls.startLoad();
              setEmpty('正在加载 HLS…');
            } catch (e) {}
          }, state.retry * 2000);
        } else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) {
          try {
            state.hls.recoverMediaError();
          } catch (e) {}
        } else {
          clearTimeout(state.loadTimer);
          state.loadTimer = null;
          setEmpty('播放失败：' + (data.details || data.type || 'unknown') + '（流可能尚未生成切片）');
          setBadge('加载失败', 'bad');
        }
      });
      return;
    }

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      clearTimeout(state.loadTimer);
      state.loadTimer = null;
      state.ready = true;
      video.src = url;
      video.play().catch(() => {});
      setEmpty('');
      startStats();
      return;
    }
    clearTimeout(state.loadTimer);
    state.loadTimer = null;
    setEmpty('当前浏览器不支持 HLS，请使用 Chrome / Firefox / Edge');
    setBadge('不支持 HLS', 'bad');
  }

  function startStats() {
    clearInterval(state.statsTimer);
    state.statsTimer = setInterval(updateStats, 1000);
    updateStats();
  }

  function updateStats() {
    if (!video.videoWidth) {
      $('#metaRes').textContent = '--';
    } else {
      $('#metaRes').textContent = video.videoWidth + '×' + video.videoHeight;
    }

    let kbps = 0;
    if (state.hls) {
      const lv = state.hls.levels && state.hls.levels[state.hls.currentLevel];
      if (lv && lv.bitrate) kbps = lv.bitrate / 1000;
    }
    $('#metaKbps').textContent = kbps ? MU.fmtKbps(kbps) : '--';

    let latency = 0;
    try {
      if (state.kind === 'live' && video.seekable && video.seekable.length) {
        latency = video.seekable.end(video.seekable.length - 1) - video.currentTime;
      }
    } catch (e) {}
    $('#metaLatency').textContent = state.kind === 'live' && latency > 0 ? latency.toFixed(1) + ' s' : '--';

    let buffer = 0;
    try {
      const t = video.currentTime;
      for (let i = 0; i < video.buffered.length; i++) {
        if (video.buffered.start(i) <= t && t <= video.buffered.end(i)) {
          buffer = video.buffered.end(i) - t;
          break;
        }
      }
    } catch (e) {}
    $('#metaBuffer').textContent = buffer > 0 ? buffer.toFixed(1) + ' s' : '--';
  }

  // 未指定档位时优先用转码档：原画跟随浏览器 ABR，弱网下会掉到 160×90 这类低分辨率，
  // 回放放大后整屏都是块，看起来就是马赛克。有标清/流畅档时默认用它们。
  async function pickDefaultVariant(app, stream) {
    try {
      const data = await MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=200', { timeout: 2500 });
      const names = new Set((data.streams || []).map((s) => s.app + '/' + s.name));
      if (names.has(app + '/' + stream + '_sd')) return 'sd';
      if (names.has(app + '/' + stream + '_ld')) return 'ld';
    } catch (e) {}
    return '';
  }

  function playLive(app, stream, variant) {
    app = cleanApp(app);
    stream = cleanToken(stream);
    if (!app || !stream) {
      setEmpty('请填写应用与流名');
      return;
    }
    state.kind = 'live';
    state.app = app;
    state.stream = stream;
    state.variant = variant || '';
    state.title = stream;
    $('#liveApp').value = app;
    $('#liveStream').value = stream;
    setMeta(stream + ' @ ' + app, 'LIVE');
    setBadge('LIVE · ' + (variant === 'sd' ? '标清' : variant === 'ld' ? '流畅' : '原画'), 'good');
    $('#playHint').textContent =
      'HLS 地址：' + liveUrl(app, stream, variant) + ' · 切片 2s，端到端延迟约 4~8s；WebRTC 会议室为亚秒级。';
    renderLiveTabs();
    syncUrl();
    attachHls(liveUrl(app, stream, variant), { live: true });
    refreshLists();
  }

  function playVod(master, title) {
    if (!master) return;
    state.kind = 'vod';
    state.app = '';
    state.stream = '';
    state.variant = '';
    state.title = title || master;
    setMeta(title || master, 'VOD');
    setBadge('VOD · 多码率', 'ok');
    $('#playHint').textContent = 'VOD 播放列表：' + master;
    $('#variantTabs').innerHTML = '';
    attachHls(master, { live: false });
  }

  function playDvr(url) {
    if (!url) return;
    destroy();
    state.kind = 'dvr';
    state.title = url.split('/').pop();
    setMeta(state.title, 'DVR');
    setBadge('DVR 录制', 'warn');
    $('#playHint').textContent = 'DVR 会话录制文件：' + url;
    $('#variantTabs').innerHTML = '';
    setEmpty('');
    video.src = url;
    video.play().catch(() => {});
    startStats();
  }

  function renderStreamList(streams) {
    const ul = $('#liveList');
    ul.innerHTML = '';
    const rows = streams.filter((s) => s.publish && s.publish.active);
    if (!rows.length) {
      ul.appendChild(MU.el('li', 'empty', '暂无发布中的流，先在会议室推流'));
      return;
    }
    rows.slice(0, 8).forEach((s) => {
      const li = MU.el('li', 'media-item' + (state.kind === 'live' && s.app === state.app && s.name === state.stream ? ' active' : ''));
      const recv = (s.kbps && s.kbps.recv_30s) || 0;
      li.innerHTML =
        '<span class="thumb mono">HLS</span>' +
        '<span class="meta"><b>' + MU.escapeHtml(s.name) + '</b>' +
        '<small>' + MU.escapeHtml(s.app) + ' · ' + MU.fmtKbps(recv) + '</small></span>' +
        '<span class="qbadge good">直播</span>';
      li.addEventListener('click', () => playLive(s.app, s.name, ''));
      ul.appendChild(li);
    });
  }

  async function refreshLists() {
    try {
      const data = await MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=100', { timeout: 3500 });
      renderStreamList(data.streams || []);
    } catch (e) {
      const ul = $('#liveList');
      ul.innerHTML = '';
      ul.appendChild(MU.el('li', 'empty', 'SRS API 不可用'));
    }
    try {
      const dvr = await MU.fetchJson('/dvr/index.json', { timeout: 3000 });
      const items = dvr.items || [];
      const ul = $('#dvrList');
      ul.innerHTML = '';
      $('#dvrHint').textContent = items.length + ' 个';
      if (!items.length) {
        ul.appendChild(MU.el('li', 'empty', '暂无录制文件'));
      } else {
        items.slice(0, 8).forEach((m) => {
          const li = MU.el('li', 'media-item');
          // 原画录制跟随浏览器 ABR，弱网下会掉到 160×90 / 几十 kbps，回放看起来就是一片马赛克，
          // 这里把分辨率和码率显示出来，并提示优先看固定档位的录制。
          const res = m.width && m.height
            ? m.width + '×' + m.height + ' · ' + (m.fps ? m.fps + 'fps · ' : '') + (m.kbps ? m.kbps + 'kbps' : '')
            : '';
          const tag = m.adaptive ? '原画·自适应' : (m.variantLabel || '录制');
          li.innerHTML =
            '<span class="thumb">MP4</span>' +
            '<span class="meta"><b>' + MU.escapeHtml(m.name) + '</b>' +
            '<small>' + MU.fmtBytes(m.size) + (res ? ' · ' + MU.escapeHtml(res) : '') +
            ' · ' + MU.escapeHtml(m.mtime) + '</small></span>' +
            '<span class="qbadge ' + (m.adaptive ? 'warn' : 'muted') + '">' + MU.escapeHtml(tag) + '</span>';
          li.addEventListener('click', () => playDvr(m.url));
          ul.appendChild(li);
        });
      }
    } catch (e) {}
    try {
      const vod = await MU.fetchJson('/vod/index.json', { timeout: 3000 });
      const items = vod.items || [];
      const ul = $('#vodList');
      ul.innerHTML = '';
      $('#vodHint').textContent = items.length + ' 个';
      if (!items.length) {
        ul.appendChild(MU.el('li', 'empty', '暂无 VOD，可用 scripts/make_vod.sh 生成'));
      } else {
        items.slice(0, 8).forEach((m) => {
          const li = MU.el('li', 'media-item');
          li.innerHTML =
            '<span class="thumb">VOD</span>' +
            '<span class="meta"><b>' + MU.escapeHtml(m.name) + '</b>' +
            '<small>' + MU.fmtBytes(m.size) + ' · ' + MU.escapeHtml(m.created) + '</small></span>' +
            '<span class="qbadge ok">多码率</span>';
          li.addEventListener('click', () => playVod(m.master, m.name));
          ul.appendChild(li);
        });
      }
    } catch (e) {}
  }

  function init() {
    video.addEventListener('error', () => {
      if (state.kind === 'dvr') setEmpty('无法播放该录制文件');
    });

    $('#liveForm').addEventListener('submit', (e) => {
      e.preventDefault();
      playLive($('#liveApp').value, $('#liveStream').value, '');
    });
    $('#btnRefresh').addEventListener('click', refreshLists);
    window.addEventListener('resize', updateStats);
    window.addEventListener('beforeunload', destroy);

    refreshLists();

    if (q.get('dvr')) {
      playDvr(q.get('dvr'));
    } else if (q.get('master')) {
      playVod(q.get('master'), q.get('title') || '');
    } else if (q.get('app') && q.get('stream')) {
      $('#liveApp').value = q.get('app');
      $('#liveStream').value = q.get('stream');
      const v = q.get('variant');
      if (v) {
        playLive(q.get('app'), q.get('stream'), v);
      } else {
        pickDefaultVariant(cleanApp(q.get('app')), cleanToken(q.get('stream'))).then((dv) =>
          playLive(q.get('app'), q.get('stream'), dv)
        );
      }
    } else {
      setMeta('未播放', '--');
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
