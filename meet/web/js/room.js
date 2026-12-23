(function () {
  'use strict';
  const q = new URLSearchParams(location.search);
  const $ = MU.$;
  const $$ = MU.$$;


  const NETEM_PROFILES = [
    { name: 'baseline', label: '正常', desc: '0ms / 0% / 不限速', delay_ms: 0, jitter_ms: 0, loss_pct: 0, bandwidth_kbps: 0 },
    { name: 'mild', label: '轻度', desc: '40ms / 1% / 不限速', delay_ms: 40, jitter_ms: 10, loss_pct: 1, bandwidth_kbps: 0 },
    { name: 'moderate', label: '中度', desc: '100ms / 5% / 1.2Mbps', delay_ms: 100, jitter_ms: 30, loss_pct: 5, bandwidth_kbps: 1200 },
    { name: 'severe', label: '重度', desc: '200ms / 15% / 500kbps', delay_ms: 200, jitter_ms: 60, loss_pct: 15, bandwidth_kbps: 500 },
    { name: 'extreme', label: '极端', desc: '400ms / 30% / 250kbps', delay_ms: 400, jitter_ms: 120, loss_pct: 30, bandwidth_kbps: 250 },
  ];

  const state = {
    room: 'demo',
    name: '',
    uid: '',
    memberName: '',
    eip: '',
    joined: false,
    leaving: false,
    kicked: false,
    watchOnly: false,
    localStream: null,
    publishSession: null,
    pubSampler: null,
    abr: null,
    abrEnabled: true,
    pubGen: 0,
    pubClosing: false,
    pubStall: 0,
    videoDead: 0,
    pubLastBytes: 0,
    pubDisconnectTimer: null,
    reconnectTimer: null,
    reconnectAttempts: 0,
    reconnecting: false,
    subs: new Map(),
    members: new Map(),
    roster: new Map(),
    kickedUids: new Set(),
    serverStreams: [],
    selected: 'self',
    tab: 'members',
    abrSnap: null,
    statsTimer: null,
    memberTimer: null,
    netemTimer: null,
    charts: {},
    lastMembersJson: '',
    // —— 新增（仅界面状态） ——
    joinAt: 0,
    durTimer: null,
    speakerTimer: null,
    activeSpeaker: null,
    mainUid: null,
    toastTimer: null,
    lastSelfGrade: '',
    shareStream: null,
  };

  const CHART_DEFS = {
    bitrate: { color: '#2B5CFF', min: 0 },
    loss: { color: '#E5484D', min: 0 },
  };

  const CONN_LABEL = {
    idle: '未加入', connecting: '正在连接', connected: '网络良好', reconnecting: '网络较弱，正在恢复',
    disconnected: '连接已断开', watch: '仅观看', kicked: '已离开会议',
  };

  /* 说话人检测（Web Audio 能量） */
  const audio = { ctx: null, nodes: new Map(), silent: 0 };


  function ago(ms) { return MU.timeText(new Date(Date.now() - ms)); }

  /* ================= 基础 UI ================= */
  /* 普通模式下的“动态”只保留结论，不暴露 WHIP / ABR / kbps 等实现细节 */
  function friendlyText(msg) {
    if (window.MEET && MEET.isLab) return msg;
    if (/^页面已就绪/.test(msg)) return '已进入会议 ' + state.room;
    if (/WHIP 推流成功/.test(msg)) return '已开始发送视频';
    // ABR 事件分三类：开启/升档只是说明，只有降档才是网络波动
    if (/ABR 已开启/.test(msg)) return '已开启自动调节';
    if (/ABR 已关闭/.test(msg)) return '已切换为固定清晰度';
    if (/^ABR/.test(msg)) {
      return /网络恢复/.test(msg) ? '网络恢复，已提升清晰度' : '网络波动，已自动降低清晰度';
    }
    if (/^上行重连第/.test(msg)) return '连接不稳定，正在重新连接';
    if (/上行重连成功/.test(msg)) return '网络已恢复，连接已重建';
    if (/上行重连失败/.test(msg)) return '重连失败，请点击「重新连接」';
    if (/^发现成员/.test(msg)) return msg.replace(/^发现成员：/, '成员加入：');
    if (/^已订阅/.test(msg)) return msg.replace(/^已订阅/, '已连接 ') + ' 的画面';
    if (/订阅 .* 失败/.test(msg)) return '同伴画面加载失败，正在重试';
    if (/getDisplayMedia|transient activation/i.test(msg)) return '没能开始屏幕共享：浏览器未授权或共享被取消';
    if (/已断开/.test(msg)) return '连接已断开';
    return msg;
  }

  function friendlyCat(cat) {
    if (window.MEET && MEET.isLab) return cat;
    const c = String(cat || 'SYS').toUpperCase();
    return { SYS: '系统', NET: '网络', JOIN: '成员', ABR: '画质', KICK: '成员' }[c] || '系统';
  }

  function log(msg, type, cat, timeStr) {
    const ul = $('#eventLog');
    if (!ul) return;
    const c = String(cat || 'SYS').toLowerCase();
    const li = MU.el('li', 'ev ev-' + c + ' ' + (type || 'info'));
    li.innerHTML = '<span class="ev-tag">' + MU.escapeHtml(friendlyCat(cat)) + '</span>' +
      '<span class="ev-body">' + MU.escapeHtml(friendlyText(msg)) + '</span>' +
      '<time>' + MU.escapeHtml(timeStr || MU.timeText()) + '</time>';
    ul.appendChild(li);
    while (ul.children.length > 60) ul.removeChild(ul.firstChild);
    ul.scrollTop = ul.scrollHeight;
  }

  function showBanner(msg, type) {
    const b = $('#banner');
    if (!b) return;
    b.textContent = msg;
    b.className = 'toast ' + (type || 'info');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(hideBanner, 4200);
  }

  function hideBanner() {
    const b = $('#banner');
    if (b) b.className = 'toast hidden';
  }

  function setConn(kind, text) {
    const el = $('#connStatus');
    if (!el) return;
    el.dataset.state = kind;
    $('#connText').textContent = text || CONN_LABEL[kind] || kind;
  }

  /* 面向参会者的网络状态：只给结论，数字放到“网络详情”里 */
  let netWasWeak = false;
  let netRecoverTimer = null;
  function applyNetPill(score, gradeText) {
    if (state.kicked || state.leaving || !state.joined) return;
    const weak = typeof score === 'number' && (score < 70 || gradeText === '一般' || gradeText === '较差');
    if (weak) {
      netWasWeak = true;
      clearTimeout(netRecoverTimer);
      netRecoverTimer = null;
      setConn('reconnecting', '网络较弱，正在调整画质');
      return;
    }
    if (netWasWeak) {
      netWasWeak = false;
      setConn('connected', '网络已恢复');
      netRecoverTimer = setTimeout(() => {
        netRecoverTimer = null;
        if (state.joined && !state.reconnecting) setConn('connected', '网络良好');
      }, 4000);
      return;
    }
    if (!netRecoverTimer && !state.reconnecting) {
      setConn(state.watchOnly ? 'watch' : 'connected');
    }
  }

  function showStageState(kind, title, desc) {
    const el = $('#stageState');
    if (!el) return;
    el.hidden = false;
    el.dataset.kind = kind;
    $('#stateTitle').textContent = title;
    $('#stateDesc').textContent = desc || '';
  }

  function hideStageState() {
    const el = $('#stageState');
    if (el) { el.hidden = true; el.dataset.kind = ''; }
  }

  /* SRS 的流名只安全支持 ASCII，中文昵称编码成 “u8 + UTF-8 十六进制” 带上服务端，
     界面显示时再还原，避免“小明”这类昵称全被剥成 guest。 */
  function decodeSlug(slug) {
    const m = /^u8((?:[0-9a-f]{2})+)$/.exec(String(slug || ''));
    if (!m) return slug;
    try {
      const bytes = [];
      for (let i = 0; i < m[1].length; i += 2) bytes.push(parseInt(m[1].substr(i, 2), 16));
      const text = new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes));
      return /[\u0000-\u001f]/.test(text) || !text ? slug : text;
    } catch (e) {
      return slug;
    }
  }

  function displayName(uid) {
    const m = /^(.*)-[a-z0-9]{4}$/.exec(uid || '');
    return m && m[1] ? decodeSlug(m[1]) : decodeSlug(uid) || '成员';
  }

  /* 昵称留空的成员统一显示为“访客 XXXX”，避免一屋子“guest”分不清 */
  function prettyMember(id) {
    const base = displayName(id);
    if (base === 'guest') {
      const m = /-([a-z0-9]{4})$/.exec(id || '');
      return '访客 ' + (m ? m[1].toUpperCase() : '');
    }
    return base;
  }

  function sanitizeRoom(s) { return (s || '').replace(/[^\w-]/g, '').slice(0, 24) || 'demo'; }
  /* 昵称 → 流名：ASCII 昵称原样保留，含中文等字符时编码成 u8+十六进制 */
  function memberSlug(s) {
    const v = (s || '').trim().slice(0, 10);
    if (!v) return 'guest';
    if (/^[A-Za-z0-9_-]+$/.test(v)) return v;
    let hex = '';
    new TextEncoder().encode(v).forEach((b) => { hex += ('0' + b.toString(16)).slice(-2); });
    return 'u8' + hex;
  }

  /* 每个标签页一个固定的 4 位后缀：
     - 同浏览器开两个标签页也各有独立标识，昵称相同或留空不会互相顶掉
     - 同一标签页刷新后标识不变，被移出的 120 秒限制仍然有效 */
  function memberSuffix() {
    try {
      let s = sessionStorage.getItem('meet.memberSuffix');
      if (!/^[a-z0-9]{4}$/.test(s || '')) {
        s = MU.rand4();
        sessionStorage.setItem('meet.memberSuffix', s);
      }
      return s;
    } catch (e) {
      return MU.rand4();
    }
  }

  /* 房间时长 */
  function fmtClock(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = (m < 10 ? '0' : '') + m;
    const ss = (s < 10 ? '0' : '') + s;
    return h ? h + ':' + mm + ':' + ss : mm + ':' + ss;
  }
  function startDuration(from) {
    state.joinAt = from || Date.now();
    clearInterval(state.durTimer);
    const tick = () => {
      const el = $('#roomDuration');
      if (el) el.textContent = fmtClock(Date.now() - state.joinAt);
    };
    tick();
    state.durTimer = setInterval(tick, 1000);
  }
  function stopDuration(reset) {
    clearInterval(state.durTimer);
    state.durTimer = null;
    if (reset) { const el = $('#roomDuration'); if (el) el.textContent = '00:00'; }
  }

  /* ================= 确认框（原 window.confirm 的界面化） ================= */
  let confirmResolve = null;
  function askConfirm(title, text, okText) {
    return new Promise((resolve) => {
      confirmResolve = resolve;
      $('#confirmTitle').textContent = title;
      $('#confirmText').textContent = text;
      $('#confirmOk').textContent = okText || '确认';
      $('#confirmDialog').classList.remove('hidden');
      $('#confirmCancel').focus();
    });
  }
  function closeConfirm(val) {
    const dlg = $('#confirmDialog');
    if (!dlg || dlg.classList.contains('hidden')) return;
    dlg.classList.add('hidden');
    if (confirmResolve) { const r = confirmResolve; confirmResolve = null; r(val); }
  }

  /* ================= 弱网档位 ================= */
  function syncNetemUI(name) {
    $$('#netemProfiles .profile-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.name === name);
    });
    $$('#netemSeg button').forEach((b) => {
      const on = b.dataset.name === name;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function initNetemProfiles() {
    const wrap = $('#netemProfiles');
    const seg = $('#netemSeg');
    if (seg) {
      NETEM_PROFILES.forEach((p) => {
        const btn = MU.el('button', null, p.label);
        btn.type = 'button';
        btn.dataset.name = p.name;
        btn.title = p.desc;
        btn.addEventListener('click', () => applyProfile(p));
        seg.appendChild(btn);
      });
    }
    if (!wrap) return;
    NETEM_PROFILES.forEach((p) => {
      const btn = MU.el('button', 'profile-btn');
      btn.type = 'button';
      btn.dataset.name = p.name;
      btn.innerHTML = '<b>' + p.label + '</b><small>' + p.desc + '</small>';
      btn.addEventListener('click', () => applyProfile(p));
      wrap.appendChild(btn);
    });
  }


  async function applyProfile(p) {
    if (!state.eip) {
      log('当前是直连模式，先“以弱网模式重新加入”才能让档位生效', 'warn', 'NET');
      showBanner('当前是直连模式，先“以弱网模式重新加入”才能让档位生效', 'warn');
      return;
    }
    try {
      await MU.fetchJson(MEET.netemUrl('/profile'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      });
      log('弱网档位切换为：' + p.label + '（' + p.desc + '）', 'warn', 'NET');
      loadNetemState();
    } catch (e) {
      log('弱网网关不可用：' + e.message, 'error', 'NET');
    }
  }

  function updateNetBadge(text) {
    const el = $('#netBadge');
    if (!el) return;
    const on = !!state.eip;
    el.textContent = on ? '弱网网关' : '直连';
    el.className = 'net-chip' + (on ? ' warn' : '');
    el.dataset.on = on ? '1' : '0';
  }

  async function loadNetemState() {
    try {
      const s = await MU.fetchJson(MEET.netemUrl('/state'), { timeout: 2500 });
      const t = s.totals || {};
      $('#nState').textContent = '在线';
      $('#nState').className = 'ok-text';
      $('#nProfile').textContent = (s.profile && s.profile.name) || 'baseline';
      $('#nFlows').textContent = t.flows == null ? '--' : t.flows;
      $('#nDrops').textContent = ((t.in_drops || 0) + (t.out_drops || 0)) + ' 包';
      $('#nPackets').textContent = (t.in_packets || 0) + ' / ' + (t.out_packets || 0);
      $('#nUptime').textContent = MU.fmtDuration(s.uptime_s);
      syncNetemUI((s.profile && s.profile.name) || 'baseline');
      $$('#netemProfiles .profile-btn').forEach((b) => b.classList.toggle('disabled', !state.eip));
    } catch (e) {
      $('#nState').textContent = '未启动';
      $('#nState').className = 'bad-text';
      $('#nProfile').textContent = '--';
    }
  }

  function openNetemSheet() {
    $('#netemSheet').classList.remove('hidden');
    loadNetemState();
  }

  /* ================= 说话人检测 ================= */
  function ensureAudio() {
    if (audio.ctx) return audio.ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { audio.ctx = new AC(); } catch (e) { audio.ctx = null; }
    return audio.ctx;
  }

  function analyserAttach(uid, stream) {
    if (!uid || !stream || audio.nodes.has(uid)) return;
    let audioTracks = [];
    try { audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : []; } catch (e) {}
    if (!audioTracks.length) return;
    const ctx = ensureAudio();
    if (!ctx) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      an.smoothingTimeConstant = 0.4;
      src.connect(an);
      audio.nodes.set(uid, { src: src, an: an, buf: new Uint8Array(an.fftSize), rms: 0 });
    } catch (e) {}
  }

  function analyserDetach(uid) {
    const n = audio.nodes.get(uid);
    if (!n) return;
    try { n.src.disconnect(); n.an.disconnect(); } catch (e) {}
    audio.nodes.delete(uid);
  }

  function setActiveSpeaker(uid) {
    state.activeSpeaker = uid;
    $$('#videoGrid .tile').forEach((t) => t.classList.toggle('speaking', !!uid && t.dataset.uid === uid));
    if (uid) {
      state.mainUid = uid;
      updateStageLayout();
    }
  }

  function speakerTick() {
    const ctx = audio.ctx;
    if (!ctx || ctx.state !== 'running' || audio.nodes.size === 0) return;
    let best = null;
    let bestV = 0;
    audio.nodes.forEach((n, uid) => {
      if (uid === state.uid) {
        const a = state.localStream && state.localStream.getAudioTracks()[0];
        if (!a || !a.enabled) { n.rms = 0; return; }
      }
      try { n.an.getByteTimeDomainData(n.buf); } catch (e) { return; }
      let sum = 0;
      for (let i = 0; i < n.buf.length; i++) { const v = (n.buf[i] - 128) / 128; sum += v * v; }
      n.rms = Math.sqrt(sum / n.buf.length);
      if (n.rms > bestV) { bestV = n.rms; best = uid; }
    });
    if (bestV > 0.028 && best) {
      audio.silent = 0;
      if (state.activeSpeaker !== best) setActiveSpeaker(best);
    } else {
      audio.silent++;
      if (state.activeSpeaker && audio.silent >= 6) {
        audio.silent = 0;
        setActiveSpeaker(null);
      }
    }
  }

  /* ================= 视频格子 & 舞台布局 ================= */
  function makeTile(uid, isSelf) {
    const grid = $('#videoGrid');
    const tile = MU.el('div', 'tile' + (isSelf ? ' self' : ''));
    tile.dataset.uid = uid;
    const shown = prettyMember(uid);
    const initial = (shown || '?').trim().charAt(0).toUpperCase() || '?';
    tile.innerHTML =
      '<video autoplay playsinline' + (isSelf ? ' muted' : '') + '></video>' +
      '<div class="tile-placeholder"><span class="ph-avatar" aria-hidden="true">' + MU.escapeHtml(initial) + '</span>' +
        '<span class="ph-text"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="M15.5 10.5l5-3v9l-5-3"/><line x1="4.5" y1="4.5" x2="19.5" y2="19.5"/></svg>摄像头已关闭</span></div>' +
      '<div class="tile-top"><span class="tile-right">' +
        '<span class="tile-host">房主</span>' +
        '<span class="tile-cam" title="摄像头已关闭"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="M15.5 10.5l5-3v9l-5-3"/><line x1="4.5" y1="4.5" x2="19.5" y2="19.5"/></svg></span>' +
        '<span class="tile-q qbadge muted">--</span></span></div>' +
      '<div class="tile-namebar">' +
        '<svg class="mi mi-on" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v2.5"/></svg>' +
        '<svg class="mi mi-off" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0"/><path d="M12 18v2.5"/><line x1="4.5" y1="4.5" x2="19.5" y2="19.5"/></svg>' +
        '<span class="tile-name"></span></div>' +
      '<div class="tile-bottom"><span class="tile-bps">--</span><span class="tile-res">--</span></div>' +
      '<div class="tile-click">点击播放</div>';
    tile.querySelector('.tile-name').textContent = isSelf ? shown + '（我）' : shown;
    tile.addEventListener('click', () => {
      const v = tile.querySelector('video');
      if (tile.classList.contains('needs-click')) {
        v.play().catch(() => {});
        tile.classList.remove('needs-click');
      }
      selectTarget(uid);
      if (state.joined) {
        state.mainUid = uid;
        updateStageLayout();
      }
    });
    grid.appendChild(tile);
    updateStageLayout();
    return tile;
  }

  // 响应式舞台：1 人居中 / 2 人两列 / 3–4 人 2×2 / 5 人以上主讲 + 缩略图
  function updateStageLayout() {
    const stage = $('#videoGrid');
    if (!stage) return;
    const tiles = $$('#videoGrid .tile');
    const n = tiles.length;
    stage.dataset.n = n === 0 ? '0' : n === 1 ? '1' : n === 2 ? '2' : n === 3 ? '3' : n === 4 ? '4' : 'many';
    const rail = stage.querySelector(':scope > .rail');
    if (n >= 5) {
      const r = rail || MU.el('div', 'rail');
      if (!r.parentNode) stage.appendChild(r);
      let main = tiles.find((t) => t.dataset.uid === state.mainUid);
      if (!main) main = tiles.find((t) => t.dataset.uid === state.activeSpeaker);
      if (!main) main = tiles.find((t) => t.dataset.uid === state.selected);
      if (!main) main = tiles.find((t) => t.dataset.uid === state.uid);
      if (!main) main = tiles[0];
      state.mainUid = main.dataset.uid;
      tiles.forEach((t) => {
        const isMain = t === main;
        t.classList.toggle('is-main', isMain);
        if (isMain) {
          if (t.parentNode !== stage || t.nextElementSibling !== r) stage.insertBefore(t, r);
        } else if (t.parentNode !== r) {
          r.appendChild(t);
        }
      });
    } else {
      if (rail) rail.remove();
      tiles.forEach((t) => {
        t.classList.remove('is-main');
        if (t.parentNode !== stage) stage.appendChild(t);
      });
    }
  }

  function tileOf(uid) {
    return $$('#videoGrid .tile').find((t) => t.dataset.uid === uid) || null;
  }

  function setTileQuality(tile, grade, bps, res) {
    if (!tile) return;
    const qb = tile.querySelector('.tile-q');
    if (qb) {
      qb.className = 'tile-q ' + qClass(grade);
      qb.textContent = grade ? grade.text : '--';
    }
    tile.querySelector('.tile-bps').textContent = bps ? MU.fmtKbps(bps) : '--';
    tile.querySelector('.tile-res').textContent = res || '--';
  }

  function attachStream(tile, stream) {
    const v = tile.querySelector('video');
    if (v.srcObject !== stream) v.srcObject = stream;
    v.play().catch(() => tile.classList.add('needs-click'));
    analyserAttach(tile.dataset.uid, stream);
  }

  function updateLocalPreview() {
    const tile = tileOf(state.uid);
    if (!tile || !state.localStream) return;
    attachStream(tile, state.localStream);
    const hasVideo = state.localStream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled);
    tile.classList.toggle('no-video', !hasVideo);
  }

  function qClass(grade) {
    return 'qbadge ' + (grade ? grade.cls : 'muted');
  }

  /* ================= 成员发现 ================= */
  async function fetchStreams() {
    const data = await MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=100', { timeout: 3500 });
    return (data.streams || []).filter((s) => s && s.app === MEET.app + '-' + state.room);
  }

  async function fetchRtcMembers() {
    const data = await MU.fetchJson(
      MEET.apiBase + '/api/v1/rtc/members/?app=' + encodeURIComponent(MEET.app + '-' + state.room),
      { timeout: 3500 }
    );
    return data && data.code === 0 ? data.members || [] : [];
  }

  async function refreshMembers() {
    if (!state.joined || state.leaving || state.kicked) return;
    let streams = [];
    let clients = [];
    try {
      const r = await Promise.all([fetchStreams(), fetchRtcMembers().catch(() => [])]);
      streams = r[0];
      clients = r[1];
    } catch (e) {
      log('SRS API 拉取成员失败：' + e.message, 'warn', 'SYS');
      return;
    }
    state.serverStreams = streams;
    const active = new Map();
    streams.forEach((s) => { if (s.publish && s.publish.active) active.set(s.name, s); });
    state.members = active;

    const roster = new Map();
    active.forEach((v, streamName) => {
      if (streamName === state.uid) return;
      roster.set(streamName, { publishing: true, member: streamName });
    });
    clients.forEach((m) => {
      if (!m || !m.name || m.name === state.memberName) return;
      let listed = false;
      roster.forEach((row) => { if (row.member === m.name) listed = true; });
      if (listed) return;
      roster.set(m.name, { publishing: !!m.publishing, member: m.name });
    });
    state.roster = roster;

    const selfStream = active.get(state.uid);
    if (selfStream && selfStream.kbps) {
      $('#serverView').textContent = '上行 ' + selfStream.kbps.recv_30s + ' kbps · 分发 ' + selfStream.kbps.send_30s + ' kbps';
    } else {
      $('#serverView').textContent = '--';
    }
    $('#serverLink').href = 'lab/monitor.html?room=' + encodeURIComponent(state.room);

    for (const uid of active.keys()) {
      if (uid === state.uid || state.kickedUids.has(uid)) continue;
      if (!state.subs.has(uid)) createSubscription(uid);
    }
    for (const uid of Array.from(state.subs.keys())) {
      if (!active.has(uid)) {
        removeSubscription(uid);
        log('成员离开：' + prettyMember(uid), 'info', 'OUT');
      }
    }
    renderMembers();
  }

  function renderMembers() {
    const ul = $('#memberList');
    if (!ul) return;
    ul.innerHTML = '';
    const rows = [{ uid: state.uid, member: state.memberName, self: true }].concat(
      Array.from(state.roster.entries())
        .map(([key, info]) => ({ uid: key, member: info.member || prettyMember(key), self: false, viewer: !info.publishing }))
        .filter((row) => row.member && row.member !== state.memberName)
    );
    rows.forEach((r) => {
      const sampler = r.self ? state.pubSampler : state.subs.get(r.uid) && state.subs.get(r.uid).sampler;
      const last = sampler && sampler.last;
      const shown = prettyMember(r.member);
      const initial = (shown || '?').trim().charAt(0).toUpperCase() || '?';
      const isLab = !!(window.MEET && MEET.isLab);
      // 普通模式只给结论（网络良好 / 网络较弱），工程数字留给 RTC Lab
      const sub = r.viewer
        ? '仅观看 · 未推流'
        : isLab
          ? (last ? MU.fmtKbps(last.bitrate) + (last.role === 'pub' ? ' · 上行' : ' · 下行') : '采样中…')
          : (last ? (last.score >= 70 ? '网络良好' : '网络较弱') : '连接中…');
      const badgeText = r.viewer ? '观看' : (last ? (isLab ? last.grade.text : (last.score >= 70 ? '良好' : '较弱')) : '--');
      const badgeCls = r.viewer ? 'muted' : (last ? last.grade.cls : 'muted');
      const li = MU.el('li', 'member' + (state.selected === r.uid ? ' active' : '') + (r.viewer ? ' viewer' : ''));
      li.dataset.uid = r.uid;
      li.innerHTML =
        '<span class="member-avatar" aria-hidden="true">' + MU.escapeHtml(initial) + '</span>' +
        '<span class="member-main">' +
          '<span class="member-name">' + MU.escapeHtml(r.self ? shown + '（我）' : shown) + (r.viewer ? '<em>观众</em>' : '') + '</span>' +
          '<span class="member-sub">' + sub + '</span>' +
        '</span>' +
        '<span class="qbadge ' + badgeCls + '">' + badgeText + '</span>' +
        (r.self ? '' : '<button class="member-kick" type="button" title="移出房间" data-kick="' + MU.escapeHtml(r.member) + '">移出</button>');
      ul.appendChild(li);
    });
    $('#memberCount').textContent = String(rows.length);
    const empty = $('#memberEmpty');
    if (empty) {
      empty.classList.toggle('hidden', rows.length > 1);
      const er = $('#emptyRoom');
      if (er) er.textContent = state.room;
    }
    const oc = $('#onlineCount');
    if (oc) oc.textContent = rows.length ? String(rows.length) : '0';
  }

  /* ================= 移出成员（房主操作） ================= */
  async function kickMember(member) {
    if (!member || member === state.uid || state.kicked) return;
    const label = prettyMember(member);
    const ok = await askConfirm(
      '移出成员',
      '把「' + label + '」移出房间？对方会立即断开推流与观看连接，并在 120 秒内无法重新加入。',
      '确认移出'
    );
    if (!ok) return;

    const app = MEET.app + '-' + state.room;
    try {
      const r = await MU.fetchJson(
        MEET.apiBase + '/api/v1/rtc/kickoff/?app=' + encodeURIComponent(app) +
          '&member=' + encodeURIComponent(member) + '&ttl=120',
        { method: 'POST', timeout: 4000 }
      );
      if (!r || r.code !== 0) throw new Error((r && r.desc) || 'code ' + (r && r.code));

      state.kickedUids.add(member);
      Array.from(state.roster.entries()).forEach(([key, info]) => {
        if (info.member === member || key === member) state.roster.delete(key);
      });
      Array.from(state.members.keys()).forEach((uid) => {
        if (uid === member) state.members.delete(uid);
      });
      Array.from(state.subs.keys()).forEach((uid) => {
        if (uid === member) removeSubscription(uid);
      });
      renderMembers();
      refreshTargetOptions();
      log('已把 ' + label + ' 移出房间，服务端关闭了 ' + r.kicked + ' 个会话', 'warn', 'KICK');
      showBanner('已把 ' + label + ' 移出房间（120 秒内不能重新加入）', 'warn');
    } catch (e) {
      log('移出 ' + label + ' 失败：' + e.message, 'error', 'KICK');
      showBanner('移出 ' + label + ' 失败：' + e.message, 'bad');
    }
  }


  // 被房主移出后，本端停止一切重连，避免继续打扰房间。
  function handleKicked() {
    if (state.kicked) return;
    state.kicked = true;
    // 被移出后刷新页面不能自动重进（还在 120 秒黑名单里）
    clearRejoin();
    state.joined = false;
    state.reconnecting = false;
    clearTimeout(state.statsTimer);
    clearTimeout(state.memberTimer);
    clearTimeout(state.netemTimer);
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.pubDisconnectTimer);
    clearInterval(state.speakerTimer);
    state.speakerTimer = null;
    stopDuration(false);
    state.pubGen++;
    for (const sub of Array.from(state.subs.values())) {
      sub.closed = true;
      clearTimeout(sub.timer);
      clearTimeout(sub.restartTimer);
      try { if (sub.session) sub.session.close(); } catch (e) {}
    }
    state.subs.clear();
    Array.from(audio.nodes.keys()).forEach(analyserDetach);
    try { if (state.publishSession) state.publishSession.close(); } catch (e) {}
    state.publishSession = null;
    setConn('kicked');
    hideStageState();
    $('#joinOverlay').classList.add('hidden');
    $('#kickedOverlay').classList.remove('hidden');
    log('你已被房主移出房间', 'error', 'KICK');
  }

  /* ================= 订阅 ================= */
  function createSubscription(uid) {
    const sub = { uid, session: null, sampler: null, gen: 0, retry: 0, timer: null, restartTimer: null, stall: 0, lastBytes: 0, closed: false };
    state.subs.set(uid, sub);
    makeTile(uid, false);
    refreshTargetOptions();
    log('发现成员：' + prettyMember(uid) + '，开始拉流', 'info', 'JOIN');
    startSubscription(sub);
  }

  async function startSubscription(sub) {
    if (sub.closed || !state.joined || state.leaving) return;
    clearTimeout(sub.timer);
    sub.timer = null;
    const gen = ++sub.gen;
    try {
      const session = await SrsRtc.play({
        baseUrl: MEET.rtcBase,
        app: MEET.app + '-' + state.room,
        stream: sub.uid,
        member: state.memberName,
        candidatePort: state.eip ? MEET.netemUdpPort : 0,
        onState: (s) => onSubState(sub, gen, s),
        onTrack: (stream) => {
          if (gen !== sub.gen) return;
          const tile = tileOf(sub.uid);
          if (tile) attachStream(tile, stream);
        },
      });
      if (gen !== sub.gen) { session.close(); return; }
      sub.session = session;
      sub.sampler = new Metrics.StatsSampler(session.pc, 'sub', sub.uid);
      sub.retry = 0;
      sub.stall = 0;
      log('已订阅 ' + prettyMember(sub.uid), 'good', 'JOIN');
    } catch (e) {
      if (gen !== sub.gen) return;
      if (e && e.status === 403) { handleKicked(); return; }
      sub.retry++;
      const delay = Math.min(8000, 800 * Math.pow(1.7, sub.retry));
      log('订阅 ' + prettyMember(sub.uid) + ' 失败（' + (e.status || e.message) + '），' + Math.round(delay / 1000) + 's 后重试', 'warn', 'NET');
      if (sub.retry <= 8 && state.members.has(sub.uid)) sub.timer = setTimeout(() => startSubscription(sub), delay);
    }
  }

  function onSubState(sub, gen, s) {
    if (gen !== sub.gen || sub.closed) return;
    if (s.connectionState === 'failed') {
      restartSubscription(sub, 'ICE failed');
    } else if (s.connectionState === 'disconnected') {
      clearTimeout(sub.restartTimer);
      sub.restartTimer = setTimeout(() => {
        if (gen === sub.gen && sub.session && sub.session.pc.connectionState !== 'connected') {
          restartSubscription(sub, 'ICE disconnected');
        }
      }, 3500);
    } else if (s.connectionState === 'connected') {
      clearTimeout(sub.restartTimer);
    }
  }

  function restartSubscription(sub, reason) {
    if (sub.closed || !state.members.has(sub.uid)) return;
    clearTimeout(sub.timer);
    clearTimeout(sub.restartTimer);
    try { if (sub.session) sub.session.close(); } catch (e) {}
    sub.session = null;
    sub.sampler = null;
    sub.gen++;
    log('订阅 ' + prettyMember(sub.uid) + ' 重连：' + reason, 'warn', 'NET');
    sub.timer = setTimeout(() => startSubscription(sub), 700);
  }

  function removeSubscription(uid) {
    const sub = state.subs.get(uid);
    if (!sub) return;
    sub.closed = true;
    clearTimeout(sub.timer);
    clearTimeout(sub.restartTimer);
    try { if (sub.session) sub.session.close(); } catch (e) {}
    state.subs.delete(uid);
    analyserDetach(uid);
    if (state.activeSpeaker === uid) {
      state.activeSpeaker = null;
      $$('#videoGrid .tile').forEach((t) => t.classList.remove('speaking'));
    }
    if (state.mainUid === uid) state.mainUid = null;
    const tile = tileOf(uid);
    if (tile) tile.remove();
    updateStageLayout();
    if (state.selected === uid) selectTarget('self');
    refreshTargetOptions();
  }

  /* ================= 发布 ================= */
  async function getMedia() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('浏览器不支持 getUserMedia（需要 HTTPS 或 localhost）');
    }
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 30, max: 30 }, facingMode: 'user' },
    };
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      if (e.name === 'OverconstrainedError') return await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      throw e;
    }
  }

  function tracksLive() {
    return state.localStream && state.localStream.getTracks().some((t) => t.readyState === 'live');
  }

  async function publishOnce() {
    if (state.leaving) return;
    if (state.shareStream) stopShare();
    state.pubClosing = true;
    if (state.publishSession) { try { state.publishSession.close(); } catch (e) {} }
    state.publishSession = null;
    state.pubSampler = null;
    state.abr = null;
    state.pubClosing = false;

    const gen = ++state.pubGen;
    setConn('connecting');
    const session = await SrsRtc.publish({
      baseUrl: MEET.rtcBase,
      app: MEET.app + '-' + state.room,
      stream: state.uid,
      member: state.memberName,
      candidatePort: state.eip ? MEET.netemUdpPort : 0,
      mediaStream: state.localStream,
      maxBitrate: MEET.defaultMaxBitrate,
      onState: (s) => onPubState(gen, s),
      onIceError: (e) => log('ICE candidate 错误：' + (e && e.errorText ? e.errorText : ''), 'warn', 'SYS'),
    });
    if (gen !== state.pubGen) { session.close(); return; }
    state.publishSession = session;
    state.pubSampler = new Metrics.StatsSampler(session.pc, 'pub', '我');
    state.pubStall = 0;
    state.pubLastBytes = 0;
    const videoTrack = state.localStream.getVideoTracks()[0] || null;
    state.abr = new Governance.AdaptiveController({
      sender: session.videoSender,
      track: videoTrack,
      onEvent: onAbrEvent,
      onUpdate: renderAbr,
    });
    if (state.abrEnabled) state.abr.enable();
    else state.abr.disable(1200);
    state.videoDead = 0;
    setConn(state.joined && state.watchOnly ? 'watch' : 'connected');
    hideStageState();
    hideBanner();
    log('WHIP 推流成功' + (state.eip ? '（经弱网网关 ' + state.eip + '）' : '（直连）'), 'good', 'SYS');
  }

  function onPubState(gen, s) {
    if (gen !== state.pubGen || state.pubClosing) return;
    if (s.connectionState === 'connected') {
      setConn(state.watchOnly ? 'watch' : 'connected');
      clearTimeout(state.pubDisconnectTimer);
      return;
    }
    if (s.connectionState === 'failed') {
      setConn('disconnected');
      schedulePublishReconnect('ICE failed');
    } else if (s.connectionState === 'disconnected') {
      setConn('reconnecting');
      showStageState('reconnecting', '连接中断', '正在等待连接恢复…');
      clearTimeout(state.pubDisconnectTimer);
      state.pubDisconnectTimer = setTimeout(() => {
        if (gen === state.pubGen && state.publishSession && state.publishSession.pc.connectionState !== 'connected') {
          schedulePublishReconnect('ICE disconnected');
        }
      }, 4000);
    }
  }

  function schedulePublishReconnect(reason) {
    if (state.leaving || state.reconnecting) return;
    if (!state.joined) return;
    if (state.watchOnly) {
      // 仅观看没有上行可重连：别把状态条一直卡在“网络较弱，正在恢复”
      state.reconnecting = false;
      hideStageState();
      setConn('watch');
      return;
    }
    state.reconnecting = true;
    state.reconnectAttempts++;
    const attempt = state.reconnectAttempts;
    if (attempt > 6) {
      state.reconnecting = false;
      setConn('disconnected');
      showStageState('disconnected', '连接已断开', '上行重连失败：' + reason + '。请检查网络后重新连接。');
      log('上行重连失败，等待手动重新连接：' + reason, 'error', 'NET');
      return;
    }
    const delay = Math.min(10000, 800 * Math.pow(1.7, attempt));
    setConn('reconnecting');
    showStageState('reconnecting', '正在重连…', '第 ' + attempt + ' 次重连 · ' + Math.round(delay / 1000) + 's 后恢复（' + reason + '）');
    log('上行重连第 ' + attempt + ' 次：' + reason, 'warn', 'NET');
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(async () => {
      try {
        if (!tracksLive()) {
          log('本地媒体轨道已结束，重新申请摄像头/麦克风', 'warn', 'SYS');
          state.localStream = await getMedia();
          updateLocalPreview();
          applyMicCamUI();
        }
        await publishOnce();
        state.reconnecting = false;
        state.reconnectAttempts = 0;
        setConn('connected');
        hideStageState();
        log('上行重连成功', 'good', 'NET');
      } catch (e) {
        state.reconnecting = false;
        if (e && e.status === 403) { handleKicked(); return; }
        log('上行重连失败：' + e.message, 'error', 'NET');
        schedulePublishReconnect('重连失败');
      }
    }, delay);
  }

  function manualReconnect() {
    if (!state.joined || state.kicked) return;
    state.reconnectAttempts = 0;
    state.reconnecting = false;
    clearTimeout(state.reconnectTimer);
    setConn('reconnecting');
    showStageState('reconnecting', '正在重连…', '手动重连中');
    for (const sub of Array.from(state.subs.values())) restartSubscription(sub, '手动重连');
    state.pubGen++;
    if (state.watchOnly) {
      state.reconnecting = false;
      hideStageState();
      setConn('watch');
      return;
    }
    publishOnce()
      .then(() => { state.reconnecting = false; setConn('connected'); hideStageState(); })
      .catch((e) => { setConn('disconnected'); showStageState('disconnected', '重连失败', (e && e.message) || '请稍后再试'); });
  }

  /* ================= ABR UI ================= */
  function initAbrLadder() {
    const wrap = $('#abrLadder');
    if (!wrap) return;
    for (let i = 0; i < Governance.LADDER.length; i++) {
      const d = MU.el('i');
      d.dataset.level = String(i);
      wrap.appendChild(d);
    }
  }

  function onAbrEvent(ev) {
    if (ev.type === 'abr') {
      log('ABR → L' + ev.level + ' ' + ev.kbps + 'kbps ' + ev.width + '×' + ev.height + '@' + ev.fps + '（' + ev.reason + '）', ev.level >= 5 ? 'warn' : 'info', 'ABR');
    } else if (ev.type === 'abr-off') {
      log('ABR 已关闭，固定 ' + ev.kbps + 'kbps', 'info', 'ABR');
    }
  }

  function renderAbr(snap) {
    if (!snap) return;
    state.abrSnap = snap;
    $('#abrState').textContent = snap.enabled ? 'L' + snap.level + ' · ' + snap.kbps + ' kbps' : '固定 ' + snap.kbps + ' kbps';
    $('#abrReason').textContent = snap.enabled
      ? snap.width + '×' + snap.height + '@' + snap.fps + ' · ' + snap.reason + (snap.audioFirst ? ' · 音频优先' : '')
      : 'ABR 关闭，码率不随网络变化';
    $('#gaugeLv').textContent = snap.enabled ? 'L' + snap.level : '关';
    $$('#abrLadder i').forEach((el) => {
      el.classList.toggle('on', snap.enabled && Number(el.dataset.level) <= snap.level);
      el.classList.toggle('current', snap.enabled && Number(el.dataset.level) === snap.level);
    });
    $('#abrBox').classList.toggle('sub', state.selected !== 'self');
  }

  /* 还没开始推流时（未入会 / 仅观看），开关状态也要如实反映到面板上。
     否则会出现“开关写着 ABR 开、旁边却写着未开启”的自相矛盾。 */
  function renderAbrIdle() {
    const on = state.abrEnabled;
    const lv = Governance.LADDER[1];
    $('#abrState').textContent = on ? '已开启' : '已关闭';
    $('#abrReason').textContent = on
      ? '入会后自动生效 · 起始 L1 ' + lv.kbps + ' kbps'
      : '固定 1200 kbps，不随网络变化';
    $('#gaugeLv').textContent = on ? '--' : '关';
    $$('#abrLadder i').forEach((el) => {
      el.classList.remove('on');
      el.classList.remove('current');
    });
  }

  /* ================= 质量面板 ================= */
  function initCharts() {
    state.charts.bitrate = new Metrics.Sparkline($('#chartBitrate'), { color: '#2B5CFF', min: 0, grid: true, window: 60, maxScale: 1.18 });
    state.charts.loss = new Metrics.Sparkline($('#chartLoss'), { color: '#E5484D', min: 0, mini: true, window: 60 });
  }

  /* 质量分弧形仪表：21 根刻度，按分数点亮；中间显示 ABR 档位 */
  const GAUGE_N = 21;
  function initGauge() {
    const svg = $('#gaugeSvg');
    if (!svg) return;
    const NS = 'http://www.w3.org/2000/svg';
    const cx = 60, cy = 66, r1 = 29, r2 = 45;
    for (let i = 0; i < GAUGE_N; i++) {
      const a = Math.PI + (i / (GAUGE_N - 1)) * Math.PI;
      const ln = document.createElementNS(NS, 'line');
      ln.setAttribute('x1', (cx + Math.cos(a) * r1).toFixed(1));
      ln.setAttribute('y1', (cy + Math.sin(a) * r1).toFixed(1));
      ln.setAttribute('x2', (cx + Math.cos(a) * r2).toFixed(1));
      ln.setAttribute('y2', (cy + Math.sin(a) * r2).toFixed(1));
      svg.appendChild(ln);
    }
  }
  function renderGauge(score, cls) {
    const g = $('#gauge');
    if (!g) return;
    g.dataset.grade = cls || 'muted';
    const ticks = $$('#gaugeSvg line');
    const n = score == null ? 0 : Math.max(0, Math.min(ticks.length, Math.round((score / 100) * ticks.length)));
    ticks.forEach((t, i) => t.classList.toggle('on', i < n));
  }

  function refreshTargetOptions() {
    const sel = $('#statTarget');
    if (!sel) return;
    const cur = state.selected;
    sel.innerHTML = '';
    const self = MU.el('option', null, '我（发送端）');
    self.value = 'self';
    sel.appendChild(self);
    for (const uid of state.members.keys()) {
      if (uid === state.uid) continue;
      const o = MU.el('option', null, prettyMember(uid) + '（订阅端）');
      o.value = uid;
      sel.appendChild(o);
    }
    sel.value = Array.from(sel.options).some((o) => o.value === cur) ? cur : 'self';
    state.selected = sel.value;
  }

  function selectTarget(uid) {
    state.selected = uid;
    const sel = $('#statTarget');
    if (sel && Array.from(sel.options).some((o) => o.value === uid)) sel.value = uid;
    renderStats();
    renderMembers();
  }

  function targetSampler() {
    if (state.selected === 'self') return state.pubSampler;
    const sub = state.subs.get(state.selected);
    return sub && sub.sampler;
  }

  function renderStats() {
    const sampler = targetSampler();
    const s = sampler && sampler.last;
    if (!s) {
      $('#scoreVal').textContent = '--';
      $('#scoreGrade').textContent = '等待采样';
      $('#scoreGrade').className = 'qbadge muted';
      $('#scoreRole').textContent = '尚未加入房间';
      $('#kRes').textContent = '--';
      ['#kRtt', '#kLoss', '#kJitter', '#kFps'].forEach((id) => ($(id).textContent = '--'));
      $('#chartBitrateMax').textContent = '--';
      renderGauge(null, 'muted');
      return;
    }
    $('#scoreVal').textContent = String(s.score);
    $('#scoreGrade').textContent = s.grade.text;
    $('#scoreGrade').className = 'qbadge ' + s.grade.cls;
    renderGauge(s.score, s.grade.cls);
    $('#scoreRole').textContent = (s.role === 'pub' ? '发布端（上行）' : '订阅端（下行）') + (s.codec ? ' · ' + s.codec : '');
    $('#kRes').textContent = s.width && s.height ? s.width + '×' + s.height : '--';
    $('#netQualLabel').textContent = state.selected === 'self' ? '本端网络质量' : '远端网络质量';
    $('#kLossLabel').textContent = s.role === 'pub' ? '上行丢包率' : '接收丢包率';
    $('#chartTitle').textContent = s.role === 'pub' ? '发送码率' : '接收码率';
    $('#kRtt').textContent = s.rttMs > 0 ? String(Math.round(s.rttMs)) : '--';
    $('#kLoss').textContent = isFinite(s.lossPct) ? (s.lossPct < 1 ? s.lossPct.toFixed(2) : s.lossPct.toFixed(1)) : '--';
    $('#kJitter').textContent = s.jitterMs > 0 ? String(Math.round(s.jitterMs)) : '--';
    $('#kFps').textContent = s.fps > 0 ? String(Math.round(s.fps)) : '--';

    const h = sampler.history || [];
    state.charts.bitrate.set(h.map((x) => x.bitrate));
    state.charts.loss.set(h.map((x) => x.lossPct));
    $('#chartBitrateMax').textContent = MU.fmtKbps(s.bitrate);
    $('#abrBox').classList.toggle('sub', state.selected !== 'self');
    applyNetPill(s.score, s.grade && s.grade.text);
  }

  /* ================= 统计循环 ================= */
  async function sampleOne(sampler, tileUid, isPub) {
    const s = await sampler.sample();
    if (!s) return;
    const tile = tileOf(tileUid);
    setTileQuality(tile, s.grade, s.bitrate, s.width ? s.width + '×' + s.height : '');
    if (isPub) {
      // 质量档位变化 → 记一条“网络变化”事件
      const gNow = s.grade ? s.grade.text : '';
      if (gNow && state.lastSelfGrade && gNow !== state.lastSelfGrade) {
        log('网络质量变化：' + state.lastSelfGrade + ' → ' + gNow + '（' + s.score + ' 分）', gNow === '优秀' || gNow === '良好' ? 'info' : 'warn', 'NET');
      }
      if (gNow) state.lastSelfGrade = gNow;
      if (state.abr) state.abr.update(s);
      const mediaOn = state.localStream && state.localStream.getTracks().some((t) => t.enabled);
      // 浏览器缺少 H.264 编码器时不报错，只是永远不发视频帧；这里明确告诉用户，避免对方一直黑屏
      const wantVideo = state.localStream && state.localStream.getVideoTracks().some((t) => t.enabled);
      if (wantVideo && s.videoBytes === 0) {
        state.videoDead++;
        if (state.videoDead === 8) {
          log('本机浏览器没有编码视频（缺少 H.264 编码器），对方只能听到声音', 'error', 'NET');
          showBanner('你的浏览器发不出视频画面：请改用 Chrome/Edge 打开，或在 Firefox 里启用 OpenH264 后重进', 'warn');
        }
      } else if (s.videoBytes > 0 && state.videoDead) {
        state.videoDead = 0;
      }
      if (mediaOn) {
        if (s.bytes > state.pubLastBytes + 100) {
          state.pubLastBytes = s.bytes;
          state.pubStall = 0;
        } else {
          state.pubStall++;
          if (state.pubStall >= 5 && state.publishSession && state.publishSession.pc.connectionState === 'connected') {
            state.pubStall = 0;
            schedulePublishReconnect('上行 5s 无数据');
          }
        }
      }
    } else {
      const sub = state.subs.get(tileUid);
      if (sub) {
        if (s.bytes > sub.lastBytes + 100) {
          sub.lastBytes = s.bytes;
          sub.stall = 0;
        } else {
          sub.stall++;
          if (sub.stall >= 8 && sub.session && sub.session.pc.connectionState === 'connected') {
            sub.stall = 0;
            restartSubscription(sub, '下行 8s 无数据');
          }
        }
      }
    }
  }

  async function statsLoop() {
    if (!state.joined || state.leaving) return;
    const jobs = [];
    if (state.pubSampler) jobs.push(sampleOne(state.pubSampler, state.uid, true));
    for (const [uid, sub] of state.subs) {
      if (sub.sampler) jobs.push(sampleOne(sub.sampler, uid, false));
    }
    await Promise.all(jobs);
    renderStats();
    renderMembers();
    state.statsTimer = setTimeout(statsLoop, 1000);
  }

  /* ================= 麦克风 / 摄像头 / 共享 ================= */
  function applyMicCamUI() {
    const a = state.localStream && state.localStream.getAudioTracks()[0];
    const v = state.localStream && state.localStream.getVideoTracks()[0];
    const micOn = !!(a && a.enabled);
    const camOn = !!(v && v.enabled);
    const bm = $('#btnMic');
    const bc = $('#btnCam');
    bm.classList.toggle('is-off', !micOn);
    bc.classList.toggle('is-off', !camOn);
    bm.querySelector('.ctrl-label').textContent = micOn ? '麦克风' : '麦克风关';
    bc.querySelector('.ctrl-label').textContent = camOn ? '摄像头' : '摄像头关';
    const tile = tileOf(state.uid);
    if (tile) {
      tile.classList.toggle('no-video', !camOn);
      tile.classList.toggle('mic-off', !micOn);
    }
  }

  function toggleMic() {
    if (!state.localStream) return;
    const t = state.localStream.getAudioTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    applyMicCamUI();
    log('麦克风' + (t.enabled ? '开启' : '关闭'), 'info', 'SYS');
  }

  function toggleCam() {
    if (!state.localStream) return;
    const t = state.localStream.getVideoTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    applyMicCamUI();
    log('摄像头' + (t.enabled ? '开启' : '关闭'), 'info', 'SYS');
  }

  function stopShare() {
    const s = state.shareStream;
    if (!s) return;
    state.shareStream = null;
    s.getTracks().forEach((t) => { try { t.stop(); } catch (e) {} });
    const camTrack = state.localStream && state.localStream.getVideoTracks()[0];
    const sender = state.publishSession && state.publishSession.videoSender;
    if (sender && camTrack) sender.replaceTrack(camTrack).catch(() => {});
    $('#btnShare').classList.remove('is-on');
    const tile = tileOf(state.uid);
    if (tile) {
      tile.classList.remove('sharing');
      if (state.localStream) attachStream(tile, state.localStream);
    }
    log('已停止共享屏幕', 'info', 'SYS');
  }

  async function toggleShare() {
    if (state.shareStream) { stopShare(); return; }
    if (!state.joined || state.watchOnly || !state.publishSession || !state.publishSession.videoSender) {
      showBanner('当前无法共享屏幕（未加入房间或处于仅观看模式）', 'warn');
      return;
    }
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) throw new Error('当前浏览器不支持屏幕共享');
      const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const track = s.getVideoTracks()[0];
      await state.publishSession.videoSender.replaceTrack(track);
      state.shareStream = s;
      const tile = tileOf(state.uid);
      if (tile) { tile.classList.add('sharing'); attachStream(tile, s); }
      $('#btnShare').classList.add('is-on');
      track.addEventListener('ended', () => { if (state.shareStream === s) stopShare(); });
      log('开始共享屏幕', 'info', 'SYS');
    } catch (e) {
      log('屏幕共享失败：' + (e && e.message ? e.message : e), 'warn', 'SYS');
      // 事件日志默认在右侧面板里，普通用户看不到：共享失败必须在主界面给一次提示。
      showBanner('没能开始屏幕共享：浏览器未授权或共享被取消，可重试', 'warn');
    }
  }

  /* ================= 加入 / 离开 ================= */
  function rememberMeeting() {
    try {
      const list = JSON.parse(localStorage.getItem('meet.recent') || '[]');
      const rec = { room: state.room, name: state.name, ts: Date.now() };
      const next = [rec].concat(list.filter((x) => x && x.room !== rec.room)).slice(0, 6);
      localStorage.setItem('meet.recent', JSON.stringify(next));
    } catch (e) {}
  }

  /* 刷新页面后自动回到同一场会议：按标签页记一个“刚才在哪个房间”的标记，
     只有同一个标签页刷新才自动重进，点邀请链接从外部打开仍需手动确认。 */
  function markRejoin(room) {
    try { sessionStorage.setItem('meet.rejoin', room || ''); } catch (e) {}
  }

  function clearRejoin() {
    try { sessionStorage.removeItem('meet.rejoin'); } catch (e) {}
  }

  function readRejoin() {
    try { return sessionStorage.getItem('meet.rejoin') || ''; } catch (e) { return ''; }
  }

  function syncUrl() {
    const u = new URL(location.href);
    u.searchParams.set('room', state.room);
    u.searchParams.set('name', state.name);
    if (state.eip) u.searchParams.set('netem', '1');
    else u.searchParams.delete('netem');
    u.searchParams.delete('eip');
    history.replaceState(null, '', u.toString());
    rememberMeeting();
    markRejoin(state.room);
  }

  function startSpeakerLoop() {
    clearInterval(state.speakerTimer);
    if (audio.ctx && audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    state.speakerTimer = setInterval(speakerTick, 320);
  }

  async function join() {
    const btn = $('#btnJoin');
    const err = $('#joinError');
    err.textContent = '';
    state.name = $('#joinName').value.trim() || 'guest';
    state.room = sanitizeRoom($('#joinRoom').value);
    // 重试入会要重新尝试取设备：上一次可能是“仅观看”，补授权后应该能正常推流
    state.watchOnly = false;
    const av = $('#userAvatar');
    if (av) av.textContent = (state.name || '我').trim().charAt(0).toUpperCase() || '我';
    const useNetem = $('#joinNetem').checked;
    state.eip = useNetem ? MU.netemEip(MEET.netemUdpPort) : '';
    // 成员标识 = 昵称 + 浏览器固定后缀，避免同名/留空昵称时两人被服务端当成同一个成员
    state.uid = memberSlug(state.name) + '-' + memberSuffix();
    state.memberName = state.uid;
    $('#roomId').textContent = state.room;
    updateNetBadge();
    syncUrl();
    setConn('connecting');

    btn.disabled = true;
    btn.textContent = '正在申请设备…';
    try {
      try {
        state.localStream = await getMedia();
        log('已获取本地音视频：' + state.localStream.getTracks().map((t) => t.kind).join(' + '), 'good', 'SYS');
        makeTile(state.uid, true);
        updateLocalPreview();
        applyMicCamUI();
      } catch (e) {
        state.watchOnly = true;
        const why = (e && (e.name || e.message)) || '未知原因';
        log('无法获取摄像头/麦克风（' + why + '），以“仅观看”模式加入', 'warn', 'SYS');
        showBanner('本机没有可用的摄像头/麦克风，已按“仅观看”加入房间', 'warn');
        setConn('watch');
        applyMicCamUI();
      }
      $('#joinOverlay').classList.add('hidden');

      btn.textContent = '正在建立 WebRTC 连接…';
      if (!state.watchOnly) {
        await publishOnce();
      }
      state.joined = true;
      state.reconnectAttempts = 0;
      hideStageState();
      document.documentElement.classList.remove('rejoining');
      startDuration(Date.now());
      startSpeakerLoop();
      await refreshMembers();
      statsLoop();
      state.memberTimer = setInterval(refreshMembers, 2000);
      state.netemTimer = setInterval(() => {
        if (!$('#netemSheet').classList.contains('hidden')) loadNetemState();
      }, 2000);
      log('已加入房间 ' + state.room, 'good', 'JOIN');
    } catch (e) {
      if (e && e.status === 403) {
        btn.disabled = false;
        btn.textContent = '加入会议';
        if (state.publishSession) { try { state.publishSession.close(); } catch (_) {} state.publishSession = null; }
        handleKicked();
        return;
      }
      const msg = e && e.name === 'NotAllowedError' ? '摄像头/麦克风权限被拒绝' : (e && e.message) || String(e);
      // 入会失败（例如刚离开就立刻重进，服务端旧推流还没释放）必须把
      // “正在恢复会议…”整块遮罩收掉，否则会永远停在恢复提示上、也看不到失败原因。
      hideStageState();
      state.joined = false;
      state.reconnecting = false;
      err.textContent = '加入失败：' + msg;
      btn.disabled = false;
      btn.textContent = '重新加入';
      setConn('idle');
      log('加入失败：' + msg, 'error', 'SYS');
      if (state.publishSession) { try { state.publishSession.close(); } catch (_) {} state.publishSession = null; }
      document.documentElement.classList.remove('rejoining');
      $('#joinOverlay').classList.remove('hidden');
    }
  }

  function leave() {
    state.leaving = true;
    clearTimeout(state.statsTimer);
    clearTimeout(state.memberTimer);
    clearTimeout(state.netemTimer);
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.pubDisconnectTimer);
    clearInterval(state.speakerTimer);
    state.speakerTimer = null;
    state.pubGen++;
    for (const sub of Array.from(state.subs.values())) {
      sub.closed = true;
      clearTimeout(sub.timer);
      clearTimeout(sub.restartTimer);
      try { if (sub.session) sub.session.close(); } catch (e) {}
    }
    state.subs.clear();
    try { if (state.publishSession) state.publishSession.close(); } catch (e) {}
    if (state.localStream) state.localStream.getTracks().forEach((t) => t.stop());
    clearRejoin();
    location.href = 'index.html';
  }

  /* ================= 标签页 & 右侧面板 ================= */
  function sideOpen() { return !$('#sidePanel').classList.contains('hidden'); }
  function syncDock() {
    const open = sideOpen();
    const bm = $('#btnMembers');
    const bn = $('#btnNet');
    if (bm) bm.classList.toggle('is-active', open && state.tab === 'members');
    if (bn) bn.classList.toggle('is-active', open && state.tab === 'network');
  }
  function switchTab(name) {
    state.tab = name;
    $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === name));
    $$('.tab-body .pane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === name));
    if (name === 'network') Object.values(state.charts).forEach((c) => c.draw());
    syncDock();
  }
  function openSide(tab) {
    $('#sidePanel').classList.remove('hidden');
    $('#app').classList.remove('side-hidden');
    switchTab(tab || state.tab || 'members');
    Object.values(state.charts).forEach((c) => c.draw());
  }
  function closeSide() {
    $('#sidePanel').classList.add('hidden');
    $('#app').classList.add('side-hidden');
    syncDock();
  }
  function toggleSide(tab) {
    if (sideOpen() && state.tab === tab) closeSide();
    else openSide(tab);
  }

  /* ================= 网络详情弹层 ================= */
  function openNetSheet() {
    const el = $('#netDetailSheet');
    if (!el) return;
    el.classList.remove('hidden');
    renderStats();
    Object.values(state.charts).forEach((c) => c.draw());
  }
  function closeNetSheet() {
    const el = $('#netDetailSheet');
    if (el) el.classList.add('hidden');
  }

  /* ================= 演示模式（仅预览） ================= */







  /* ================= 初始化 ================= */
  function init() {
    document.body.classList.toggle('mode-lab', !!(window.MEET && MEET.mode === 'lab'));
    initCharts();
    initGauge();
    initAbrLadder();
    renderAbrIdle();
    initNetemProfiles();
    refreshTargetOptions();

    $('#btnJoin').addEventListener('click', join);
    $('#btnLeave').addEventListener('click', leave);
    $('#btnMic').addEventListener('click', toggleMic);
    $('#btnCam').addEventListener('click', toggleCam);
    $('#btnShare').addEventListener('click', toggleShare);
    $('#btnStateRetry').addEventListener('click', manualReconnect);
    $('#btnClearLog').addEventListener('click', () => { $('#eventLog').innerHTML = ''; });
    $('#btnMembers').addEventListener('click', () => toggleSide('members'));
    $('#btnNet').addEventListener('click', openNetSheet);
    $('#connStatus').addEventListener('click', openNetSheet);
    $('#connStatus').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openNetSheet(); }
    });
    $('#btnCloseNetSheet').addEventListener('click', closeNetSheet);
    $('#netDetailSheet').addEventListener('click', (e) => { if (e.target === $('#netDetailSheet')) closeNetSheet(); });
    $('#btnCloseSide').addEventListener('click', closeSide);
    $('#btnAbr').addEventListener('click', () => {
      state.abrEnabled = !state.abrEnabled;
      $('#btnAbr').classList.toggle('is-on', state.abrEnabled);
      $('#btnAbr').querySelector('span').textContent = state.abrEnabled ? 'ABR 开' : 'ABR 关';
      if (state.abr) {
        if (state.abrEnabled) state.abr.enable();
        else state.abr.disable(1200);
      } else {
        // 还没推流：控制器不存在，也要把面板文案同步过来
        renderAbrIdle();
      }
    });
    $('#btnNetem').addEventListener('click', openNetemSheet);
    $('#btnCloseSheet').addEventListener('click', () => $('#netemSheet').classList.add('hidden'));
    $('#netemSheet').addEventListener('click', (e) => { if (e.target === $('#netemSheet')) $('#netemSheet').classList.add('hidden'); });
    $('#btnJoinNetem').addEventListener('click', () => {
      syncUrl();
      const u = new URL(location.href);
      u.searchParams.set('netem', '1');
      location.href = u.toString();
    });
    $('#btnJoinDirect').addEventListener('click', () => {
      const u = new URL(location.href);
      u.searchParams.delete('netem');
      u.searchParams.delete('eip');
      location.href = u.toString();
    });
    $('#btnCopy').addEventListener('click', async () => {      const u = new URL(location.href);
      u.searchParams.set('room', state.room);
      // 邀请链接只带房间号：对方的昵称由对方自己填，否则会顶着自己的名字进会
      u.searchParams.delete('name');
      if (state.eip) u.searchParams.set('netem', '1');
      try {
        await navigator.clipboard.writeText(u.toString());
        log('邀请链接已复制', 'good', 'SYS');
        showBanner('邀请链接已复制，发给同伴即可加入', 'good');
      } catch (e) {
        prompt('复制邀请链接：', u.toString());
      }
    });
    $('#btnInviteEmpty').addEventListener('click', () => $('#btnCopy').click());
    $('#statTarget').addEventListener('change', (e) => selectTarget(e.target.value));

    // 更多菜单 & 全屏
    const moreMenu = $('#moreMenu');
    $('#btnMore').addEventListener('click', (e) => { e.stopPropagation(); moreMenu.classList.toggle('hidden'); });
    document.addEventListener('click', (e) => {
      if (!moreMenu.classList.contains('hidden') && !e.target.closest('#moreMenu') && !e.target.closest('#btnMore')) moreMenu.classList.add('hidden');
    });
    $('#menuNetem').addEventListener('click', () => { moreMenu.classList.add('hidden'); openNetemSheet(); });
    $('#menuNetInfo').addEventListener('click', () => { moreMenu.classList.add('hidden'); openNetSheet(); });
    $('#menuCopy').addEventListener('click', () => { moreMenu.classList.add('hidden'); $('#btnCopy').click(); });
    // 返回首页也要走完整的离开流程：关掉推流/订阅并清掉“刷新自动重进”标记，
    // 否则下次进同一房间会被当成刷新，直接自动推流并显示“正在恢复会议…”。
    $('#menuHome').addEventListener('click', () => { leave(); });
    const brandLink = document.querySelector('.brand');
    if (brandLink) brandLink.addEventListener('click', (e) => { e.preventDefault(); leave(); });
    $('#btnFull').addEventListener('click', () => {
      try {
        if (document.fullscreenElement) document.exitFullscreen();
        else document.documentElement.requestFullscreen();
      } catch (e) {}
    });
    $('#memberList').addEventListener('click', (e) => {
      const kick = e.target.closest('.member-kick');
      if (kick) { kickMember(kick.dataset.kick); return; }
      const li = e.target.closest('.member');
      if (li) selectTarget(li.dataset.uid);
    });
    $('#btnKickedHome').addEventListener('click', () => { location.href = 'index.html'; });

    // 确认框
    $('#confirmOk').addEventListener('click', () => closeConfirm(true));
    $('#confirmCancel').addEventListener('click', () => closeConfirm(false));
    $('#confirmDialog').addEventListener('click', (e) => { if (e.target === $('#confirmDialog')) closeConfirm(false); });

    // 标签页
    $$('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));
    // 支持 ?tab=members|events|network 直达某个面板
    switchTab(/^(members|events)$/.test(q.get('tab') || '') ? q.get('tab') : 'members');

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (!moreMenu.classList.contains('hidden')) { moreMenu.classList.add('hidden'); return; }
        if (!$('#confirmDialog').classList.contains('hidden')) { closeConfirm(false); return; }
        if (!$('#netemSheet').classList.contains('hidden')) { $('#netemSheet').classList.add('hidden'); return; }
        if (!$('#netDetailSheet').classList.contains('hidden')) { closeNetSheet(); return; }
      }
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (e.key === 'm' || e.key === 'M') toggleMic();
      if (e.key === 'v' || e.key === 'V') toggleCam();
    });
    window.addEventListener('beforeunload', () => {
      if (state.publishSession) { try { state.publishSession.close(); } catch (e) {} }
      for (const sub of state.subs.values()) { try { if (sub.session) sub.session.close(); } catch (e) {} }
    });
    window.addEventListener('resize', () => {
      Object.values(state.charts).forEach((c) => c.draw());
    });

    // 移动端默认收起右侧面板，由底部「成员 / 网络」按钮唤出
    if (window.matchMedia('(max-width: 768px)').matches) closeSide();

    
    state.room = sanitizeRoom(q.get('room') || MEET.defaultRoom);
    state.name = (q.get('name') || '').slice(0, 20);
    const useNetem = q.get('netem') === '1' || !!q.get('eip');
    state.eip = q.get('eip') || (useNetem ? MU.netemEip(MEET.netemUdpPort) : '');

    $('#roomId').textContent = state.room;
    $('#joinName').value = state.name;
    $('#joinRoom').value = state.room;
    $('#joinNetem').checked = useNetem;
    updateNetBadge();
    setConn('idle');
    log('页面已就绪，房间 ' + state.room + (state.eip ? '，弱网网关 ' + state.eip : '，直连模式'), 'info', 'SYS');

    // 同一标签页刷新（URL 里还带着房间号）→ 自动回到刚才的会议，不用再输一次。
    // 加入遮罩已经在 head 里被 CSS 藏掉，这里直接开始恢复，界面保持原样。
    if (q.get('room') && readRejoin() === state.room) {
      showStageState('reconnecting', '正在恢复会议…', '正在重新连接，画面马上回来');
      setTimeout(join, 0);
    } else {
      document.documentElement.classList.remove('rejoining');
      if (q.get('autostart') === '1' && state.name) setTimeout(join, 300);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();