/* 服务端监控：SRS HTTP API + 弱网网关 + DVR/VOD 索引 */
(function () {
  const q = new URLSearchParams(location.search);
  const $ = MU.$;
  const FILTER_ROOM = (q.get('room') || '').replace(/[^\w-]/g, '').slice(0, 24);

  const state = {
    streams: [],
    clients: [],
    summary: null,
    netem: null,
    dvr: [],
    vod: [],
    recvHist: [],
    sendHist: [],
    timer: null,
    netemBusy: false,
  };

  const chartRecv = new Metrics.Sparkline($('#chartRecv'), { color: '#22d3ee', min: 0 });
  const chartSend = new Metrics.Sparkline($('#chartSend'), { color: '#a78bfa', min: 0 });

  function setBadge(el, text, cls) {
    el.textContent = text;
    el.className = 'badge ' + (cls || 'muted');
  }

  function filteredStreams() {
    if (!FILTER_ROOM) return state.streams;
    return state.streams.filter((s) => s.app === MEET.app + '-' + FILTER_ROOM);
  }

  function filteredClients() {
    if (!FILTER_ROOM) return state.clients;
    return state.clients.filter((c) => c.app === MEET.app + '-' + FILTER_ROOM);
  }

  function videoText(v) {
    if (!v || !v.codec) return '--';
    const size = v.width && v.height ? ' ' + v.width + '×' + v.height : '';
    return v.codec + size;
  }

  function audioText(a) {
    if (!a || !a.codec) return '--';
    const rate = a.sample_rate ? ' ' + Math.round(a.sample_rate / 1000) + 'k' : '';
    return a.codec + rate;
  }

  function roomOf(app) {
    if (!app) return '';
    const prefix = MEET.app + '-';
    return app.indexOf(prefix) === 0 ? app.slice(prefix.length) : app;
  }

  function renderStreams() {
    const rows = filteredStreams();
    const tb = $('#streamRows');
    tb.innerHTML = '';
    if (!rows.length) {
      const tr = MU.el('tr');
      tr.innerHTML = '<td class="empty" colspan="8">' + (FILTER_ROOM ? '该房间暂无流' : '暂无流，进入会议室推流后出现') + '</td>';
      tb.appendChild(tr);
      $('#streamHint').textContent = '0 条';
      return;
    }
    rows.forEach((s) => {
      const publish = s.publish && s.publish.active;
      const room = roomOf(s.app);
      const tr = MU.el('tr');
      const kbps = s.kbps || {};
      tr.innerHTML =
        '<td><span class="muted mono">' + MU.escapeHtml(s.app) + '</span><br /><b>' + MU.escapeHtml(s.name) + '</b></td>' +
        '<td>' + (publish ? '<span class="qbadge good">推流中</span>' : '<span class="qbadge muted">空闲</span>') + '</td>' +
        '<td class="num">' + (s.clients || 0) + '</td>' +
        '<td class="num">' + Math.round(kbps.recv_30s || 0) + '</td>' +
        '<td class="num">' + Math.round(kbps.send_30s || 0) + '</td>' +
        '<td class="num">' + MU.escapeHtml(videoText(s.video)) + '</td>' +
        '<td class="num">' + MU.escapeHtml(audioText(s.audio)) + '</td>' +
        '<td>' +
        '<a href="room.html?room=' + encodeURIComponent(room) + '&name=guest">房间</a> · ' +
        '<a href="play.html?app=' + encodeURIComponent(s.app) + '&stream=' + encodeURIComponent(s.name) + '">HLS</a>' +
        '</td>';
      tb.appendChild(tr);
    });
    $('#streamHint').textContent = rows.length + ' 条';
  }

  function renderClients() {
    const rows = filteredClients();
    const tb = $('#clientRows');
    tb.innerHTML = '';
    if (!rows.length) {
      const tr = MU.el('tr');
      tr.innerHTML = '<td class="empty" colspan="7">暂无客户端</td>';
      tb.appendChild(tr);
      $('#clientHint').textContent = '0 个';
      return;
    }
    rows.forEach((c) => {
      const kbps = c.kbps || {};
      const alive = Number(c.alive || 0);
      const aliveSec = alive > 1000 ? alive / 1000 : alive;
      const tr = MU.el('tr');
      tr.innerHTML =
        '<td class="num">' + MU.escapeHtml(c.id) + '</td>' +
        '<td class="num">' + MU.escapeHtml(c.ip || '--') + '</td>' +
        '<td>' + MU.escapeHtml(String(c.type || '--')) + '</td>' +
        '<td><span class="muted mono">' + MU.escapeHtml(c.app || '') + '</span>' +
        (c.stream ? ' / ' + MU.escapeHtml(c.stream) : '') + '</td>' +
        '<td class="num">' + MU.fmtDuration(aliveSec) + '</td>' +
        '<td class="num">' + Math.round(kbps.recv_30s || 0) + '</td>' +
        '<td class="num">' + Math.round(kbps.send_30s || 0) + '</td>';
      tb.appendChild(tr);
    });
    $('#clientHint').textContent = rows.length + ' 个';
  }

  function renderServer() {
    const sum = state.summary;
    if (!sum || !sum.data) return;
    const self = sum.data.self || {};
    const sys = sum.data.system || {};
    const facts = [
      ['版本', self.version || '--'],
      ['PID', String(self.pid || '--')],
      ['运行时长', MU.fmtDuration(self.srs_uptime || 0)],
      ['CPU', (sys.cpu_percent != null ? Number(sys.cpu_percent).toFixed(2) : '--') + ' %'],
      ['内存', self.mem_kbyte ? MU.fmtBytes(self.mem_kbyte * 1024) + ' · ' + Number(self.mem_percent || 0).toFixed(1) + '%' : '--'],
      ['系统连接', (sys.conn_sys || 0) + ' / UDP ' + (sys.conn_sys_udp || 0)],
    ];
    $('#serverFacts').innerHTML = facts
      .map((f) => '<div><span>' + MU.escapeHtml(f[0]) + '</span><b>' + MU.escapeHtml(f[1]) + '</b></div>')
      .join('');
    $('#kVersion').textContent = 'v' + (self.version || '--');
  }

  function renderRooms() {
    const rooms = new Map();
    filteredStreams().forEach((s) => {
      if (!s.app || s.app.indexOf(MEET.app + '-') !== 0) return;
      if (!(s.publish && s.publish.active)) return;
      const room = roomOf(s.app);
      const rec = rooms.get(room) || { room, members: 0, kbps: 0 };
      rec.members++;
      rec.kbps += (s.kbps && s.kbps.recv_30s) || 0;
      rooms.set(room, rec);
    });
    const ul = $('#roomList');
    ul.innerHTML = '';
    $('#roomCount').textContent = String(rooms.size);
    if (!rooms.size) {
      ul.appendChild(MU.el('li', 'empty', '暂无发布中的房间'));
      return;
    }
    rooms.forEach((r) => {
      const li = MU.el('li');
      li.innerHTML =
        '<span class="name">' + MU.escapeHtml(r.room) + '</span>' +
        '<small>' + r.members + ' 人 · ' + MU.fmtKbps(r.kbps) + '</small>' +
        '<a href="room.html?room=' + encodeURIComponent(r.room) + '&name=guest">进入</a>';
      ul.appendChild(li);
    });
  }

  function renderKpis() {
    const streams = filteredStreams();
    const clients = filteredClients();
    const pub = streams.filter((s) => s.publish && s.publish.active).length;
    const recv = streams.reduce((a, s) => a + ((s.kbps && s.kbps.recv_30s) || 0), 0);
    const send = streams.reduce((a, s) => a + ((s.kbps && s.kbps.send_30s) || 0), 0);
    $('#kStreams').textContent = String(streams.length);
    $('#kStreamsSub').textContent = '发布中 ' + pub;
    $('#kClients').textContent = String(clients.length);
    $('#kRecv').textContent = MU.fmtKbps(recv);
    $('#kSend').textContent = MU.fmtKbps(send);
    if (state.summary && state.summary.data && state.summary.data.self) {
      $('#kUptime').textContent = MU.fmtDuration(state.summary.data.self.srs_uptime || 0);
    }
    $('#chartNow').textContent = '接收 ' + MU.fmtKbps(recv) + ' / 分发 ' + MU.fmtKbps(send);

    state.recvHist.push(recv);
    state.sendHist.push(send);
    if (state.recvHist.length > 90) state.recvHist.shift();
    if (state.sendHist.length > 90) state.sendHist.shift();
    chartRecv.set(state.recvHist);
    chartSend.set(state.sendHist);
  }

  async function applyProfile(name) {
    if (state.netemBusy) return;
    state.netemBusy = true;
    try {
      await MU.fetchJson(MEET.netemUrl('/profile'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
        timeout: 4000,
      });
      await loadNetem();
    } catch (e) {
      setBadge($('#netemBadge'), '切换失败', 'bad');
    } finally {
      state.netemBusy = false;
    }
  }

  function renderNetem() {
    const n = state.netem;
    const badge = $('#netemBadge');
    if (!n) {
      setBadge(badge, '未启动', 'bad');
      $('#nProfile').textContent = '--';
      $('#nFlows').textContent = '--';
      $('#nPackets').textContent = '--';
      $('#nDrops').textContent = '--';
      $('#kNetem').textContent = '离线';
      $('#kNetemSub').textContent = 'python3 netem/netem_gateway.py';
      return;
    }
    setBadge(badge, '在线 · ' + n.listen, 'ok');
    const p = n.profile || {};
    const totals = n.totals || {};
    $('#nProfile').textContent = p.name || 'baseline';
    $('#nFlows').textContent = String(totals.flows || 0);
    $('#nPackets').textContent = (totals.in_packets || 0) + ' / ' + (totals.out_packets || 0);
    $('#nDrops').textContent = String((totals.in_drops || 0) + (totals.out_drops || 0));
    $('#kNetem').textContent = p.name || 'baseline';
    $('#kNetemSub').textContent = '网关在线 · ' + (totals.flows || 0) + ' 条流';

    const wrap = $('#netemProfiles');
    const names = Object.keys(n.profiles || {});
    wrap.innerHTML = '';
    names.forEach((name) => {
      const pr = n.profiles[name];
      const btn = MU.el('button', 'profile-btn' + (p.name === name ? ' active' : ''));
      btn.innerHTML = '<b>' + MU.escapeHtml(name) + '</b><small>' +
        (pr.delay_ms || 0) + 'ms · ' + (pr.loss_pct || 0) + '%' +
        (pr.bandwidth_kbps ? ' · ' + pr.bandwidth_kbps + 'k' : '') + '</small>';
      btn.addEventListener('click', () => applyProfile(name));
      wrap.appendChild(btn);
    });

    const tb = $('#netemRows');
    const flows = n.flows || [];
    tb.innerHTML = '';
    if (!flows.length) {
      const tr = MU.el('tr');
      tr.innerHTML = '<td class="empty" colspan="5">暂无经过网关的流</td>';
      tb.appendChild(tr);
      return;
    }
    flows.slice(0, 8).forEach((f) => {
      const tr = MU.el('tr');
      tr.innerHTML =
        '<td class="num">' + MU.escapeHtml(f.client) + '</td>' +
        '<td class="num">' + MU.fmtDuration(f.age_s || 0) + '</td>' +
        '<td class="num">' + (f.in_packets || 0) + '</td>' +
        '<td class="num">' + (f.out_packets || 0) + '</td>' +
        '<td class="num">' + ((f.in_drops || 0) + (f.out_drops || 0)) + '</td>';
      tb.appendChild(tr);
    });
  }

  function renderMedia() {
    const dvr = state.dvr;
    const vod = state.vod;
    const dl = $('#dvrList');
    dl.innerHTML = '';
    $('#dvrHint').textContent = dvr.length + ' 个';
    if (!dvr.length) {
      dl.appendChild(MU.el('li', 'empty', '暂无录制文件，推流结束会产出 MP4'));
    } else {
      dvr.slice(0, 6).forEach((m) => {
        const li = MU.el('li');
        li.innerHTML =
          '<span class="name">' + MU.escapeHtml(m.name) + '</span>' +
          '<small>' + MU.fmtBytes(m.size) + ' · ' + MU.escapeHtml(m.mtime) + '</small>' +
          '<a href="play.html?dvr=' + encodeURIComponent(m.url) + '">播放</a>';
        dl.appendChild(li);
      });
    }
    const vl = $('#vodList');
    vl.innerHTML = '';
    $('#vodHint').textContent = vod.length + ' 个';
    if (!vod.length) {
      vl.appendChild(MU.el('li', 'empty', '暂无 VOD，可用 scripts/make_vod.sh 生成'));
    } else {
      vod.slice(0, 6).forEach((m) => {
        const li = MU.el('li');
        li.innerHTML =
          '<span class="name">' + MU.escapeHtml(m.name) + '</span>' +
          '<small>' + MU.fmtBytes(m.size) + '</small>' +
          '<a href="play.html?master=' + encodeURIComponent(m.master) + '&title=' + encodeURIComponent(m.name) + '">播放</a>';
        vl.appendChild(li);
      });
    }
  }

  async function loadSrs() {
    try {
      const [sum, streams, clients] = await Promise.all([
        MU.fetchJson(MEET.apiBase + '/api/v1/summaries', { timeout: 3500 }),
        MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=100', { timeout: 3500 }),
        MU.fetchJson(MEET.apiBase + '/api/v1/clients/?count=100', { timeout: 3500 }),
      ]);
      state.summary = sum;
      state.streams = streams.streams || [];
      state.clients = clients.clients || [];
      setBadge($('#apiBadge'), 'API 在线 · ' + ((sum.data && sum.data.self && sum.data.self.version) || ''), 'ok');
      renderServer();
      renderKpis();
      renderStreams();
      renderClients();
      renderRooms();
    } catch (e) {
      setBadge($('#apiBadge'), 'API 不可用', 'bad');
    }
  }

  async function loadNetem() {
    try {
      state.netem = await MU.fetchJson(MEET.netemUrl('/state'), { timeout: 3000 });
    } catch (e) {
      state.netem = null;
    }
    renderNetem();
  }

  async function loadMedia() {
    try {
      const [dvr, vod] = await Promise.all([
        MU.fetchJson('/dvr/index.json', { timeout: 3000 }),
        MU.fetchJson('/vod/index.json', { timeout: 3000 }),
      ]);
      state.dvr = dvr.items || [];
      state.vod = vod.items || [];
    } catch (e) {}
    renderMedia();
  }

  async function refresh() {
    await Promise.all([loadSrs(), loadNetem()]);
    await loadMedia();
  }

  async function init() {
    if (FILTER_ROOM) {
      const b = $('#roomFilter');
      b.classList.remove('hidden');
      b.textContent = '房间：' + FILTER_ROOM;
      b.className = 'badge warn';
    }
    chartRecv.draw();
    chartSend.draw();
    $('#btnRefresh').addEventListener('click', refresh);
    window.addEventListener('resize', () => {
      chartRecv.draw();
      chartSend.draw();
    });
    await refresh();
    state.timer = setInterval(refresh, 2000);
    window.addEventListener('beforeunload', () => clearInterval(state.timer));
  }

  document.addEventListener('DOMContentLoaded', init);
})();
