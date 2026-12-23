/* 会议房间：WHIP 推流 + WHEP 拉流 + 成员发现 + 质量面板 + ABR + 断线重连 + 弱网演练 */
(function () {
  const q = new URLSearchParams(location.search);
  const $ = MU.$;

  const NETEM_PROFILES = [
    { name: 'baseline', label: '正常', desc: '0ms / 0% / 不限速', delay_ms: 0, jitter_ms: 0, loss_pct: 0, bandwidth_kbps: 0 },
    { name: 'mild', label: '轻微', desc: '40ms / 1% / 不限速', delay_ms: 40, jitter_ms: 10, loss_pct: 1, bandwidth_kbps: 0 },
    { name: 'moderate', label: '中度', desc: '100ms / 5% / 1.2Mbps', delay_ms: 100, jitter_ms: 30, loss_pct: 5, bandwidth_kbps: 1200 },
    { name: 'severe', label: '严重', desc: '200ms / 15% / 500kbps', delay_ms: 200, jitter_ms: 60, loss_pct: 15, bandwidth_kbps: 500 },
    { name: 'extreme', label: '极端', desc: '400ms / 30% / 250kbps', delay_ms: 400, jitter_ms: 120, loss_pct: 30, bandwidth_kbps: 250 },
  ];

  const state = {
    room: 'demo',
    name: '',
    uid: '',
    // 稳定的成员标识：同一个名字推流和拉流都用它，踢人时按它拉黑，重进也拦得住。
    memberName: '',
    eip: '',
    joined: false,
    leaving: false,
    kicked: false,
    // 本机没有可用摄像头/麦克风时降级为仅观看（仍然订阅其他人的画面）
    watchOnly: false,
    localStream: null,
    publishSession: null,
    pubSampler: null,
    abr: null,
    abrEnabled: true,
    pubGen: 0,
    pubClosing: false,
    pubStall: 0,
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
    statsTimer: null,
    memberTimer: null,
    netemTimer: null,
    charts: {},
    lastMembersJson: '',
  };

  const CHART_DEFS = {
    bitrate: { color: '#22d3ee', min: 0 },
    loss: { color: '#fb7185', min: 0 },
    rtt: { color: '#fbbf24', min: 0 },
    fps: { color: '#34d399', min: 0 },
  };

  // ---------- 基础 UI ----------
  function log(msg, type) {
    const ul = $('#eventLog');
    const li = MU.el('li', 'event ' + (type || 'info'));
    li.innerHTML = '<time>' + MU.timeText() + '</time><span>' + MU.escapeHtml(msg) + '</span>';
    ul.appendChild(li);
    while (ul.children.length > 40) ul.removeChild(ul.firstChild);
    ul.scrollTop = ul.scrollHeight;
  }

  function showBanner(msg, type) {
    const b = $('#banner');
    b.textContent = msg;
    b.className = 'banner ' + (type || 'warn');
  }

  function hideBanner() {
    $('#banner').className = 'banner hidden';
  }

  // ---------- 右侧抽屉：成员 / 质量 ----------
  function setSideTab(tab) {
    const stats = tab === 'stats';
    $('#tabMembers').classList.toggle('active', !stats);
    $('#tabStats').classList.toggle('active', stats);
    $('#paneMembers').classList.toggle('hidden', stats);
    $('#paneStats').classList.toggle('hidden', !stats);
    // 曲线在隐藏状态拿不到画布宽度，展开后补一次重绘。
    requestAnimationFrame(() => Object.values(state.charts).forEach((c) => c.draw()));
  }

  function openSide(tab) {
    $('#sidePanel').classList.remove('closed');
    setSideTab(tab);
  }

  function closeSide() {
    $('#sidePanel').classList.add('closed');
  }

  function setPubBadge(text, cls) {
    const el = $('#pubState');
    el.textContent = text;
    el.className = 'badge ' + (cls || 'muted');
  }

  function qClass(grade) {
    return 'qbadge ' + (grade ? grade.cls : 'muted');
  }

  function displayName(uid) {
    // stream 名格式：<ascii-name>-<4位随机>，去掉随机后缀作为显示名
    const m = /^(.*)-[a-z0-9]{4}$/.exec(uid || '');
    return m && m[1] ? m[1] : uid || '成员';
  }

  function sanitizeRoom(s) {
    return (s || '').replace(/[^\w-]/g, '').slice(0, 24) || 'demo';
  }

  function asciiName(s) {
    const v = (s || '').replace(/[^\w-]/g, '').slice(0, 16);
    return v || 'guest';
  }

  // ---------- 弱网档位 ----------
  function initNetemProfiles() {
    const wrap = $('#netemProfiles');
    NETEM_PROFILES.forEach((p) => {
      const btn = MU.el('button', 'profile-btn');
      btn.dataset.name = p.name;
      btn.innerHTML = '<b>' + p.label + '</b><small>' + p.desc + '</small>';
      btn.addEventListener('click', () => applyProfile(p));
      wrap.appendChild(btn);
    });
  }

  async function applyProfile(p) {
    if (!state.eip) {
      log('当前是直连模式，先“以弱网模式重新加入”才能让档位生效', 'warn');
      return;
    }
    try {
      await MU.fetchJson(MEET.netemUrl('/profile'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p),
      });
      log('弱网档位切换为：' + p.label + '（' + p.desc + '）', 'warn');
      loadNetemState();
    } catch (e) {
      log('弱网网关不可用：' + e.message, 'error');
    }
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
      MU.$$('#netemProfiles .profile-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.name === (s.profile && s.profile.name));
        b.classList.toggle('disabled', !state.eip);
      });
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

  // ---------- 视频格子 ----------
  function makeTile(uid, isSelf) {
    const grid = $('#videoGrid');
    const tile = MU.el('div', 'tile' + (isSelf ? ' self' : ''));
    tile.dataset.uid = uid;
    tile.innerHTML =
      '<video autoplay playsinline' + (isSelf ? ' muted' : '') + '></video>' +
      '<div class="tile-top"><span class="tile-name"></span><span class="tile-q qbadge muted">--</span></div>' +
      '<div class="tile-bottom"><span class="tile-bps">--</span><span class="tile-res">--</span></div>' +
      '<div class="tile-placeholder">摄像头关闭</div>' +
      '<div class="tile-click">点击播放</div>';
    tile.querySelector('.tile-name').textContent = isSelf ? '我（' + displayName(uid) + '）' : displayName(uid);
    tile.addEventListener('click', () => {
      const v = tile.querySelector('video');
      if (tile.classList.contains('needs-click')) {
        v.play().catch(() => {});
        tile.classList.remove('needs-click');
      }
      selectTarget(uid);
    });
    grid.appendChild(tile);
    updateGridMode();
    return tile;
  }

  // 只有一个人时把格子限制在合适宽度并居中，避免整块屏幕被一张大脸铺满。
  function updateGridMode() {
    const grid = $('#videoGrid');
    grid.classList.toggle('solo', grid.children.length === 1);
  }

  function tileOf(uid) {
    return MU.$$('#videoGrid .tile').find((t) => t.dataset.uid === uid) || null;
  }

  function setTileQuality(tile, grade, bps, res) {
    if (!tile) return;
    const qb = tile.querySelector('.tile-q');
    qb.className = 'tile-q ' + qClass(grade);
    qb.textContent = grade ? grade.text : '--';
    tile.querySelector('.tile-bps').textContent = bps ? MU.fmtKbps(bps) : '--';
    tile.querySelector('.tile-res').textContent = res || '--';
  }

  function attachStream(tile, stream) {
    const v = tile.querySelector('video');
    if (v.srcObject !== stream) v.srcObject = stream;
    v.play().catch(() => tile.classList.add('needs-click'));
  }

  function updateLocalPreview() {
    const tile = tileOf(state.uid);
    if (!tile || !state.localStream) return;
    attachStream(tile, state.localStream);
    const hasVideo = state.localStream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled);
    tile.classList.toggle('no-video', !hasVideo);
  }

  // ---------- 成员发现 ----------
  async function fetchStreams() {
    const data = await MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=100', { timeout: 3500 });
    return (data.streams || []).filter((s) => s && s.app === MEET.app + '-' + state.room);
  }

  // 只观看的成员没有推流，streams API 看不到；由 SRS 的 members API 按会话统计。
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
      const r = await Promise.all([
        fetchStreams(),
        fetchRtcMembers().catch(() => []),
      ]);
      streams = r[0];
      clients = r[1];
    } catch (e) {
      log('SRS API 拉取成员失败：' + e.message, 'warn');
      return;
    }
    state.serverStreams = streams;
    const active = new Map();
    streams.forEach((s) => {
      if (s.publish && s.publish.active) active.set(s.name, s);
    });
    state.members = active;

    // 名册 = 发布者 + 只观看的成员。发布者以 streams 为准，键是 stream；RTC 会话按成员名
    // 聚合，成员名是去掉随机后缀的稳定名，踢人时用它才能在对方重进时拦住。
    const roster = new Map();
    active.forEach((v, streamName) => {
      if (streamName === state.uid) return;
      roster.set(streamName, { publishing: true, member: displayName(streamName) });
    });
    clients.forEach((m) => {
      if (!m || !m.name || m.name === state.memberName) return;
      // 已推流的成员已经按 stream 列过，避免同名重复。
      let listed = false;
      roster.forEach((row) => {
        if (row.member === m.name) listed = true;
      });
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
    $('#serverLink').href = 'monitor.html?room=' + encodeURIComponent(state.room);

    // 新成员 -> 订阅；离开 -> 关闭
    for (const uid of active.keys()) {
      if (uid === state.uid || state.kickedUids.has(displayName(uid))) continue;
      if (!state.subs.has(uid)) {
        createSubscription(uid);
      }
    }
    for (const uid of Array.from(state.subs.keys())) {
      if (!active.has(uid)) {
        removeSubscription(uid);
        log('成员离开：' + displayName(uid), 'info');
      }
    }
    renderMembers();
  }

  function renderMembers() {
    const ul = $('#memberList');
    ul.innerHTML = '';
    const rows = [{ uid: state.uid, member: state.memberName, self: true }].concat(
      Array.from(state.roster.entries())
        .map(([key, info]) => ({ uid: key, member: info.member || displayName(key), self: false, viewer: !info.publishing }))
        .filter((row) => row.member && row.member !== state.memberName)
    );
    rows.forEach((r) => {
      const sampler = r.self ? state.pubSampler : state.subs.get(r.uid) && state.subs.get(r.uid).sampler;
      const last = sampler && sampler.last;
      const li = MU.el('li', 'member' + (state.selected === r.uid ? ' active' : '') + (r.viewer ? ' viewer' : ''));
      li.dataset.uid = r.uid;
      li.innerHTML =
        '<span class="member-dot ' + (r.self ? 'self' : '') + '"></span>' +
        '<span class="member-name">' +
        MU.escapeHtml(r.self ? displayName(r.member) + '（我）' : displayName(r.member)) +
        (r.viewer ? '<em>观众</em>' : '') +
        '</span>' +
        '<span class="member-bps">' + (r.viewer ? '--' : last ? MU.fmtKbps(last.bitrate) : '--') + '</span>' +
        '<span class="qbadge ' + (r.viewer ? 'muted' : last ? last.grade.cls : 'muted') + '">' +
        (r.viewer ? '观看' : last ? last.grade.text : '--') +
        '</span>' +
        (r.self ? '' : '<button class="member-kick" title="移出房间" data-kick="' + MU.escapeHtml(r.member) + '">移出</button>');
      ul.appendChild(li);
    });
    $('#memberCount').textContent = String(rows.length);
  }

  // ---------- 移出成员（房主操作） ----------
  async function kickMember(member) {
    if (!member || member === state.memberName || state.kicked) return;
    const label = displayName(member);
    if (!window.confirm('把「' + label + '」移出房间？\n\n服务端会立即断开对方的推流与观看连接，并在 120 秒内拒绝该成员重新加入。')) {
      return;
    }

    const app = MEET.app + '-' + state.room;
    try {
      const r = await MU.fetchJson(
        MEET.apiBase + '/api/v1/rtc/kickoff/?app=' + encodeURIComponent(app) +
          '&member=' + encodeURIComponent(member) + '&ttl=120',
        { method: 'POST', timeout: 4000 }
      );
      if (!r || r.code !== 0) throw new Error((r && r.desc) || 'code ' + (r && r.code));

      state.kickedUids.add(member);
      // 该成员可能既有推流又有观看会话，按成员名清掉所有本地痕迹。
      Array.from(state.roster.entries()).forEach(([key, info]) => {
        if (info.member === member || key === member) state.roster.delete(key);
      });
      Array.from(state.members.keys()).forEach((uid) => {
        if (displayName(uid) === member) state.members.delete(uid);
      });
      Array.from(state.subs.keys()).forEach((uid) => {
        if (displayName(uid) === member) removeSubscription(uid);
      });
      renderMembers();
      refreshTargetOptions();
      log('已把 ' + label + ' 移出房间，服务端关闭了 ' + r.kicked + ' 个会话', 'warn');
      showBanner('已把 ' + label + ' 移出房间（120 秒内不能重新加入）', 'warn');
    } catch (e) {
      log('移出 ' + label + ' 失败：' + e.message, 'error');
    }
  }

  // 被房主移出后，本端停止一切重连，避免继续打扰房间。
  function handleKicked() {
    if (state.kicked) return;
    state.kicked = true;
    state.joined = false;
    document.body.classList.remove('joined');
    state.reconnecting = false;
    clearTimeout(state.statsTimer);
    clearTimeout(state.memberTimer);
    clearTimeout(state.netemTimer);
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.pubDisconnectTimer);
    state.pubGen++;
    for (const sub of Array.from(state.subs.values())) {
      sub.closed = true;
      clearTimeout(sub.timer);
      clearTimeout(sub.restartTimer);
      try {
        if (sub.session) sub.session.close();
      } catch (e) {}
    }
    state.subs.clear();
    try {
      if (state.publishSession) state.publishSession.close();
    } catch (e) {}
    state.publishSession = null;
    setPubBadge('已被移出', 'bad');
    $('#joinOverlay').classList.add('hidden');
    $('#kickedOverlay').classList.remove('hidden');
    log('你已被房主移出房间', 'error');
  }

  // ---------- 订阅 ----------
  function createSubscription(uid) {
    const sub = {
      uid,
      session: null,
      sampler: null,
      gen: 0,
      retry: 0,
      timer: null,
      restartTimer: null,
      stall: 0,
      lastBytes: 0,
      closed: false,
    };
    state.subs.set(uid, sub);
    makeTile(uid, false);
    refreshTargetOptions();
    log('发现成员：' + displayName(uid) + '，开始拉流', 'info');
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
      if (gen !== sub.gen) {
        session.close();
        return;
      }
      sub.session = session;
      sub.sampler = new Metrics.StatsSampler(session.pc, 'sub', sub.uid);
      sub.retry = 0;
      sub.stall = 0;
      log('已订阅 ' + displayName(sub.uid), 'good');
    } catch (e) {
      if (gen !== sub.gen) return;
      if (e && e.status === 403) {
        handleKicked();
        return;
      }
      sub.retry++;
      const delay = Math.min(8000, 800 * Math.pow(1.7, sub.retry));
      log('订阅 ' + displayName(sub.uid) + ' 失败（' + (e.status || e.message) + '），' + Math.round(delay / 1000) + 's 后重试', 'warn');
      if (sub.retry <= 8 && state.members.has(sub.uid)) {
        sub.timer = setTimeout(() => startSubscription(sub), delay);
      }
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
    try {
      if (sub.session) sub.session.close();
    } catch (e) {}
    sub.session = null;
    sub.sampler = null;
    sub.gen++;
    log('订阅 ' + displayName(sub.uid) + ' 重连：' + reason, 'warn');
    sub.timer = setTimeout(() => startSubscription(sub), 700);
  }

  function removeSubscription(uid) {
    const sub = state.subs.get(uid);
    if (!sub) return;
    sub.closed = true;
    clearTimeout(sub.timer);
    clearTimeout(sub.restartTimer);
    try {
      if (sub.session) sub.session.close();
    } catch (e) {}
    state.subs.delete(uid);
    const tile = tileOf(uid);
    if (tile) tile.remove();
    updateGridMode();
    if (state.selected === uid) selectTarget('self');
    refreshTargetOptions();
  }

  // ---------- 发布 ----------
  async function getMedia() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('浏览器不支持 getUserMedia（需要 HTTPS 或 localhost）');
    }
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: {
        width: { ideal: 1280, max: 1280 },
        height: { ideal: 720, max: 720 },
        frameRate: { ideal: 30, max: 30 },
        facingMode: 'user',
      },
    };
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (e) {
      if (e.name === 'OverconstrainedError') {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      }
      throw e;
    }
  }

  function tracksLive() {
    return state.localStream && state.localStream.getTracks().some((t) => t.readyState === 'live');
  }

  async function publishOnce() {
    if (state.leaving) return;
    state.pubClosing = true;
    if (state.publishSession) {
      try {
        state.publishSession.close();
      } catch (e) {}
    }
    state.publishSession = null;
    state.pubSampler = null;
    state.abr = null;
    state.pubClosing = false;

    const gen = ++state.pubGen;
    setPubBadge('连接中…', 'warn');
    const session = await SrsRtc.publish({
      baseUrl: MEET.rtcBase,
      app: MEET.app + '-' + state.room,
      stream: state.uid,
      member: state.memberName,
      candidatePort: state.eip ? MEET.netemUdpPort : 0,
      mediaStream: state.localStream,
      maxBitrate: MEET.defaultMaxBitrate,
      onState: (s) => onPubState(gen, s),
      onIceError: (e) => log('ICE candidate 错误：' + (e && e.errorText ? e.errorText : ''), 'warn'),
    });
    if (gen !== state.pubGen) {
      session.close();
      return;
    }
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
    else state.abr.disable();
    setPubBadge('已连接', 'ok');
    hideBanner();
    log('WHIP 推流成功' + (state.eip ? '（经弱网网关 ' + state.eip + '）' : '（直连）'), 'good');
  }

  function onPubState(gen, s) {
    if (gen !== state.pubGen || state.pubClosing) return;
    if (s.connectionState === 'connected') {
      setPubBadge('已连接', 'ok');
      clearTimeout(state.pubDisconnectTimer);
      return;
    }
    if (s.connectionState === 'failed') {
      setPubBadge('已断开', 'bad');
      schedulePublishReconnect('ICE failed');
    } else if (s.connectionState === 'disconnected') {
      setPubBadge('重连中', 'warn');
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
    // 仅观看模式没有上行，不存在重连
    if (state.watchOnly) return;
    state.reconnecting = true;
    state.reconnectAttempts++;
    const attempt = state.reconnectAttempts;
    if (attempt > 6) {
      showBanner('上行重连失败，点击底部“重连”重试：' + reason, 'bad');
      state.reconnecting = false;
      return;
    }
    const delay = Math.min(10000, 800 * Math.pow(1.7, attempt));
    showBanner('上行连接中断（' + reason + '），' + Math.round(delay / 1000) + 's 后进行第 ' + attempt + ' 次重连…', 'warn');
    log('上行重连第 ' + attempt + ' 次：' + reason, 'warn');
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(async () => {
      try {
        if (!tracksLive()) {
          log('本地媒体轨道已结束，重新申请摄像头/麦克风', 'warn');
          state.localStream = await getMedia();
          updateLocalPreview();
          applyMicCamUI();
        }
        await publishOnce();
        state.reconnecting = false;
        state.reconnectAttempts = 0;
        log('上行重连成功', 'good');
      } catch (e) {
        state.reconnecting = false;
        if (e && e.status === 403) {
          handleKicked();
          return;
        }
        log('上行重连失败：' + e.message, 'error');
        schedulePublishReconnect('重连失败');
      }
    }, delay);
  }

  function manualReconnect() {
    if (!state.joined || state.kicked) return;
    state.reconnectAttempts = 0;
    state.reconnecting = false;
    clearTimeout(state.reconnectTimer);
    showBanner('正在手动重连…', 'warn');
    for (const sub of Array.from(state.subs.values())) {
      restartSubscription(sub, '手动重连');
    }
    state.pubGen++;
    if (state.watchOnly) {
      state.reconnecting = false;
      hideBanner();
      return;
    }
    publishOnce()
      .then(() => {
        state.reconnecting = false;
        hideBanner();
      })
      .catch((e) => showBanner('重连失败：' + e.message, 'bad'));
  }

  // ---------- ABR UI ----------
  function initAbrLadder() {
    const wrap = $('#abrLadder');
    for (let i = 0; i < Governance.LADDER.length; i++) {
      const d = MU.el('i');
      d.dataset.level = String(i);
      wrap.appendChild(d);
    }
  }

  function onAbrEvent(ev) {
    if (ev.type === 'abr') {
      log('ABR → L' + ev.level + ' ' + ev.kbps + 'kbps ' + ev.width + '×' + ev.height + '@' + ev.fps + '（' + ev.reason + '）', ev.level >= 5 ? 'warn' : 'info');
    } else if (ev.type === 'abr-off') {
      log('ABR 已关闭，固定 ' + ev.kbps + 'kbps', 'info');
    }
  }

  function renderAbr(snap) {
    if (!snap) return;
    $('#abrState').textContent = snap.enabled
      ? 'L' + snap.level + ' · ' + snap.kbps + ' kbps'
      : '固定 ' + snap.kbps + ' kbps';
    $('#abrReason').textContent = snap.enabled
      ? snap.width + '×' + snap.height + '@' + snap.fps + ' · ' + snap.reason + (snap.audioFirst ? ' · 音频优先' : '')
      : 'ABR 关闭，码率不随网络变化';
    MU.$$('#abrLadder i').forEach((el) => {
      el.classList.toggle('on', snap.enabled && Number(el.dataset.level) <= snap.level);
      el.classList.toggle('current', snap.enabled && Number(el.dataset.level) === snap.level);
    });
    // 订阅端没有发送控制权
    $('#abrBox').classList.toggle('sub', state.selected !== 'self');
  }

  // ---------- 质量面板 ----------
  function initCharts() {
    state.charts.bitrate = new Metrics.Sparkline($('#chartBitrate'), CHART_DEFS.bitrate);
    state.charts.loss = new Metrics.Sparkline($('#chartLoss'), CHART_DEFS.loss);
    state.charts.rtt = new Metrics.Sparkline($('#chartRtt'), CHART_DEFS.rtt);
    state.charts.fps = new Metrics.Sparkline($('#chartFps'), CHART_DEFS.fps);
  }

  function refreshTargetOptions() {
    const sel = $('#statTarget');
    const cur = state.selected;
    sel.innerHTML = '';
    const self = MU.el('option', null, '我（发送端）');
    self.value = 'self';
    sel.appendChild(self);
    for (const uid of state.members.keys()) {
      if (uid === state.uid) continue;
      const o = MU.el('option', null, displayName(uid) + '（订阅端）');
      o.value = uid;
      sel.appendChild(o);
    }
    sel.value = Array.from(sel.options).some((o) => o.value === cur) ? cur : 'self';
    state.selected = sel.value;
  }

  function selectTarget(uid) {
    state.selected = uid;
    const sel = $('#statTarget');
    if (Array.from(sel.options).some((o) => o.value === uid)) sel.value = uid;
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
      ['#kBitrate', '#kRtt', '#kLoss', '#kJitter', '#kFps', '#kRes'].forEach((id) => ($(id).textContent = '--'));
      return;
    }
    $('#scoreRing').style.setProperty('--p', s.score);
    $('#scoreVal').textContent = String(s.score);
    $('#scoreGrade').textContent = s.grade.text;
    $('#scoreGrade').className = 'qbadge ' + s.grade.cls;
    $('#scoreRole').textContent = s.role === 'pub' ? '发布端（上行）' : '订阅端（下行）';
    $('#scoreCodec').textContent = 'codec ' + (s.codec || '--');
    $('#kBitrate').textContent = MU.fmtKbps(s.bitrate);
    $('#kRtt').textContent = MU.fmtMs(s.rttMs);
    $('#kLoss').textContent = MU.fmtPct(s.lossPct);
    $('#kJitter').textContent = MU.fmtMs(s.jitterMs);
    $('#kFps').textContent = s.fps > 0 ? Math.round(s.fps) + ' fps' : '--';
    $('#kRes').textContent = s.width && s.height ? s.width + '×' + s.height : '--';

    const h = sampler.history;
    state.charts.bitrate.set(h.map((x) => x.bitrate));
    state.charts.loss.set(h.map((x) => x.lossPct));
    state.charts.rtt.set(h.map((x) => x.rttMs));
    state.charts.fps.set(h.map((x) => x.fps));
    $('#chartBitrateMax').textContent = MU.fmtKbps(s.bitrate);
    $('#chartLossMax').textContent = MU.fmtPct(s.lossPct);
    $('#chartRttMax').textContent = MU.fmtMs(s.rttMs);
    $('#chartFpsMax').textContent = s.fps > 0 ? Math.round(s.fps) + '' : '--';
    $('#abrBox').classList.toggle('sub', state.selected !== 'self');
  }

  // ---------- 统计循环 ----------
  async function sampleOne(sampler, tileUid, isPub) {
    const s = await sampler.sample();
    if (!s) return;
    const tile = tileOf(tileUid);
    setTileQuality(tile, s.grade, s.bitrate, s.width ? s.width + '×' + s.height : '');
    if (isPub) {
      if (state.abr) state.abr.update(s);
      // 上行看门狗：连续 5s 字节数不增长，且本地仍有媒体，判定假连接
      const mediaOn = state.localStream && state.localStream.getTracks().some((t) => t.enabled);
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

  // ---------- 麦克风/摄像头 ----------
  function applyMicCamUI() {
    const a = state.localStream && state.localStream.getAudioTracks()[0];
    const v = state.localStream && state.localStream.getVideoTracks()[0];
    $('#btnMic').classList.toggle('off', !a || !a.enabled);
    $('#btnCam').classList.toggle('off', !v || !v.enabled);
    $('#btnMic').querySelector('span:last-child').textContent = a && a.enabled ? '麦克风' : '麦克风已关';
    $('#btnCam').querySelector('span:last-child').textContent = v && v.enabled ? '摄像头' : '摄像头已关';
    const tile = tileOf(state.uid);
    if (tile) tile.classList.toggle('no-video', !v || !v.enabled);
  }

  function toggleMic() {
    if (!state.localStream) return;
    const t = state.localStream.getAudioTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    applyMicCamUI();
    log('麦克风' + (t.enabled ? '开启' : '关闭'), 'info');
  }

  function toggleCam() {
    if (!state.localStream) return;
    const t = state.localStream.getVideoTracks()[0];
    if (!t) return;
    t.enabled = !t.enabled;
    applyMicCamUI();
    log('摄像头' + (t.enabled ? '开启' : '关闭'), 'info');
  }

  // ---------- 加入 / 离开 ----------
  function syncUrl() {
    const u = new URL(location.href);
    u.searchParams.set('room', state.room);
    u.searchParams.set('name', state.name);
    if (state.eip) u.searchParams.set('netem', '1');
    else u.searchParams.delete('netem');
    u.searchParams.delete('eip');
    history.replaceState(null, '', u.toString());
  }

  async function join() {
    const btn = $('#btnJoin');
    const err = $('#joinError');
    err.textContent = '';
    state.name = $('#joinName').value.trim() || 'guest';
    state.room = sanitizeRoom($('#joinRoom').value);
    const useNetem = $('#joinNetem').checked;
    state.eip = useNetem ? MU.netemEip(MEET.netemUdpPort) : '';
    state.memberName = asciiName(state.name);
    state.uid = state.memberName + '-' + MU.rand4();
    $('#roomId').textContent = state.room;
    $('#netBadge').textContent = state.eip ? '弱网网关' : '直连';
    $('#netBadge').className = 'badge ' + (state.eip ? 'warn' : 'muted');
    syncUrl();

    btn.disabled = true;
    btn.textContent = '正在申请设备…';
    try {
      try {
        state.localStream = await getMedia();
        log('已获取本地音视频：' + state.localStream.getTracks().map((t) => t.kind).join(' + '), 'good');
        makeTile(state.uid, true);
        updateLocalPreview();
        applyMicCamUI();
      } catch (e) {
        // 没有摄像头/麦克风（虚拟机、远程桌面、无外设的电脑很常见）时降级为仅观看，
        // 这样任意一台电脑都能加入房间并看到其他人的画面。
        state.watchOnly = true;
        const why = (e && (e.name || e.message)) || '未知原因';
        log('无法获取摄像头/麦克风（' + why + '），以“仅观看”模式加入', 'warn');
        showBanner('本机没有可用的摄像头/麦克风，已按“仅观看”加入房间', 'warn');
        setPubBadge('仅观看', 'muted');
        applyMicCamUI();
      }
      $('#joinOverlay').classList.add('hidden');

      btn.textContent = '正在建立 WebRTC 连接…';
      if (!state.watchOnly) {
        await publishOnce();
      }
      state.joined = true;
      state.reconnectAttempts = 0;
      document.body.classList.add('joined');
      $('#controlHint').textContent = '房间 ' + state.room + ' · ' + state.uid;
      await refreshMembers();
      statsLoop();
      state.memberTimer = setInterval(refreshMembers, 2000);
      state.netemTimer = setInterval(() => {
        if (!$('#netemSheet').classList.contains('hidden')) loadNetemState();
      }, 2000);
      log('已加入房间 ' + state.room, 'good');
    } catch (e) {
      if (e && e.status === 403) {
        btn.disabled = false;
        btn.textContent = '加入会议';
        if (state.publishSession) {
          try {
            state.publishSession.close();
          } catch (_) {}
          state.publishSession = null;
        }
        handleKicked();
        return;
      }
      const msg = e && e.name === 'NotAllowedError' ? '摄像头/麦克风权限被拒绝' : (e && e.message) || String(e);
      err.textContent = '加入失败：' + msg;
      btn.disabled = false;
      btn.textContent = '重新加入';
      log('加入失败：' + msg, 'error');
      if (state.publishSession) {
        try {
          state.publishSession.close();
        } catch (_) {}
        state.publishSession = null;
      }
      if (!state.localStream) $('#joinOverlay').classList.remove('hidden');
    }
  }

  function leave() {
    state.leaving = true;
    clearTimeout(state.statsTimer);
    clearTimeout(state.memberTimer);
    clearTimeout(state.netemTimer);
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.pubDisconnectTimer);
    state.pubGen++;
    for (const sub of Array.from(state.subs.values())) {
      sub.closed = true;
      clearTimeout(sub.timer);
      clearTimeout(sub.restartTimer);
      try {
        if (sub.session) sub.session.close();
      } catch (e) {}
    }
    state.subs.clear();
    try {
      if (state.publishSession) state.publishSession.close();
    } catch (e) {}
    if (state.localStream) state.localStream.getTracks().forEach((t) => t.stop());
    location.href = 'index.html';
  }

  // ---------- 初始化 ----------
  function init() {
    state.room = sanitizeRoom(q.get('room') || MEET.defaultRoom);
    state.name = (q.get('name') || '').slice(0, 20);
    const useNetem = q.get('netem') === '1' || !!q.get('eip');
    state.eip = q.get('eip') || (useNetem ? MU.netemEip(MEET.netemUdpPort) : '');

    $('#roomId').textContent = state.room;
    $('#joinName').value = state.name;
    $('#joinRoom').value = state.room;
    $('#joinNetem').checked = useNetem;
    $('#netBadge').textContent = state.eip ? '弱网网关' : '直连';
    $('#netBadge').className = 'badge ' + (state.eip ? 'warn' : 'muted');

    initCharts();
    initAbrLadder();
    initNetemProfiles();
    refreshTargetOptions();

    $('#btnJoin').addEventListener('click', join);
    $('#btnLeave').addEventListener('click', leave);
    $('#btnMic').addEventListener('click', toggleMic);
    $('#btnCam').addEventListener('click', toggleCam);
    $('#btnReconnect').addEventListener('click', manualReconnect);
    $('#btnClearLog').addEventListener('click', () => ($('#eventLog').innerHTML = ''));
    $('#btnStats').addEventListener('click', () => {
      if ($('#sidePanel').classList.contains('closed') || $('#paneStats').classList.contains('hidden')) {
        openSide('stats');
        $('#btnStats').classList.add('active');
      } else {
        closeSide();
        $('#btnStats').classList.remove('active');
      }
    });
    $('#btnMembers').addEventListener('click', () => {
      if ($('#sidePanel').classList.contains('closed') || !$('#paneStats').classList.contains('hidden')) {
        openSide('members');
        $('#btnMembers').classList.add('active');
      } else {
        closeSide();
        $('#btnMembers').classList.remove('active');
      }
    });
    $('#tabMembers').addEventListener('click', () => setSideTab('members'));
    $('#tabStats').addEventListener('click', () => {
      setSideTab('stats');
      $('#btnStats').classList.add('active');
      $('#btnMembers').classList.remove('active');
    });
    $('#btnDrawerClose').addEventListener('click', () => {
      closeSide();
      $('#btnStats').classList.remove('active');
      $('#btnMembers').classList.remove('active');
    });
    $('#btnAbr').addEventListener('click', () => {
      state.abrEnabled = !state.abrEnabled;
      $('#btnAbr').classList.toggle('active', state.abrEnabled);
      $('#btnAbr').querySelector('span:last-child').textContent = state.abrEnabled ? 'ABR 开' : 'ABR 关';
      if (state.abr) {
        if (state.abrEnabled) state.abr.enable();
        else state.abr.disable(1200);
      }
    });
    $('#btnNetem').addEventListener('click', openNetemSheet);
    $('#btnCloseSheet').addEventListener('click', () => $('#netemSheet').classList.add('hidden'));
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
    $('#btnCopy').addEventListener('click', async () => {
      const u = new URL(location.href);
      u.searchParams.set('room', state.room);
      if (state.name) u.searchParams.set('name', state.name);
      if (state.eip) u.searchParams.set('netem', '1');
      try {
        await navigator.clipboard.writeText(u.toString());
        log('邀请链接已复制', 'good');
      } catch (e) {
        prompt('复制邀请链接：', u.toString());
      }
    });
    $('#statTarget').addEventListener('change', (e) => selectTarget(e.target.value));
    $('#memberList').addEventListener('click', (e) => {
      const kick = e.target.closest('.member-kick');
      if (kick) {
        kickMember(kick.dataset.kick);
        return;
      }
      const li = e.target.closest('.member');
      if (li) selectTarget(li.dataset.uid);
    });
    $('#btnKickedHome').addEventListener('click', () => {
      location.href = 'index.html';
    });
    document.addEventListener('keydown', (e) => {
      if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
      if (e.key === 'm' || e.key === 'M') toggleMic();
      if (e.key === 'v' || e.key === 'V') toggleCam();
    });
    window.addEventListener('beforeunload', () => {
      if (state.publishSession) {
        try {
          state.publishSession.close();
        } catch (e) {}
      }
      for (const sub of state.subs.values()) {
        try {
          if (sub.session) sub.session.close();
        } catch (e) {}
      }
    });
    window.addEventListener('resize', () => {
      Object.values(state.charts).forEach((c) => c.draw());
    });

    setPubBadge('未加入', 'muted');
    log('页面已就绪，房间 ' + state.room + (state.eip ? '，弱网网关 ' + state.eip : '，直连模式'), 'info');

    // 支持 ?autostart=1 自动加入（用于无头浏览器联调）
    if (q.get('autostart') === '1' && state.name) {
      setTimeout(join, 300);
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
