(function () {
  'use strict';

  /* 服务地址统一来自 js/config.js */
  var q = new URLSearchParams(location.search);
  var DEFAULT_ROOM = (window.MEET && MEET.defaultRoom) || 'demo';
  var apiBase = (window.MEET && MEET.apiBase) || (location.protocol + '//' + location.hostname + ':11985');
  var IS_LAB = !!(window.MEET && MEET.isLab);
  var RECENT_KEY = 'meet.recent';

  function $(sel) { return document.querySelector(sel); }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fetchJson(url, timeout) {
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, timeout || 4000);
    return fetch(url, { cache: 'no-store', signal: ctl.signal }).then(function (res) {
      if (!res.ok) { var err = new Error('HTTP ' + res.status); err.status = res.status; throw err; }
      return res.json();
    }).finally(function () { clearTimeout(timer); });
  }

  function randomRoom() {
    var chars = 'abcdefghjkmnpqrstuvwxyz23456789', s = '';
    for (var i = 0; i < 4; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
    return 'room-' + s;
  }

  function cleanRoom(v) {
    return (v || '').replace(/[^\w-]/g, '').slice(0, 24) || 'demo';
  }

  function roomUrl(room, name) {
    var u = new URL('room.html', location.href);
    u.searchParams.set('room', room);
    if (name) u.searchParams.set('name', name);
    return u.toString();
  }

  /* ================= 实验室入口（默认隐藏） ================= */
  if (IS_LAB) $('#labLink').classList.remove('hidden');
  document.addEventListener('keydown', function (e) {
    // Shift + L：开发者快捷入口，普通用户不会看到任何提示
    if (e.shiftKey && (e.key === 'L' || e.key === 'l')) location.href = 'lab/monitor.html';
  });

  /* ================= 加入 / 创建 ================= */
  var qName = $('#qName');
  var qRoom = $('#qRoom');
  qRoom.value = q.get('room') || DEFAULT_ROOM;
  qName.value = q.get('name') || '';

  $('#btnRandom').addEventListener('click', function () {
    qRoom.value = randomRoom();
    qRoom.focus();
    qRoom.select();
  });

  $('#quickJoin').addEventListener('submit', function (e) {
    e.preventDefault();
    var name = qName.value.trim() || '我';
    location.href = roomUrl(cleanRoom(qRoom.value), name);
  });

  var created = null;
  function createMeeting() {
    var name = qName.value.trim() || '我';
    var room = randomRoom();
    created = { room: room, name: name };
    qRoom.value = room;
    $('#createRoom').textContent = '会议 ' + room;
    $('#btnEnterRoom').href = roomUrl(room, name);
    $('#createResult').classList.remove('hidden');
    $('#createResult').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  $('#btnCreate').addEventListener('click', createMeeting);
  $('#btnCreateTop').addEventListener('click', function () {
    createMeeting();
    qRoom.focus();
    qRoom.select();
  });

  $('#btnCopyLink').addEventListener('click', function () {
    if (!created) return;
    // 只复制房间号：对方的昵称由对方自己填，避免两人同名
    var link = roomUrl(created.room, '');
    var done = function () {
      $('#btnCopyLink').textContent = '已复制';
      setTimeout(function () { $('#btnCopyLink').textContent = '复制邀请链接'; }, 1800);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(link).then(done, function () { window.prompt('复制邀请链接：', link); });
    } else {
      window.prompt('复制邀请链接：', link);
    }
  });

  /* ================= 最近会议 ================= */
  function readRecent() {
    try {
      var list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list.filter(function (x) { return x && x.room; }) : [];
    } catch (e) {
      return [];
    }
  }

  function fmtAgo(ts) {
    if (!ts) return '';
    var diff = Date.now() - ts;
    if (diff < 60e3) return '刚刚';
    if (diff < 3600e3) return Math.floor(diff / 60e3) + ' 分钟前';
    if (diff < 24 * 3600e3) return Math.floor(diff / 3600e3) + ' 小时前';
    var d = new Date(ts);
    return (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日';
  }

  function renderRecent() {
    var ul = $('#recentList');
    var list = readRecent();
    if (!list.length) {
      ul.innerHTML = '<li class="empty">还没有会议记录，先加入或创建一场会议吧</li>';
      return;
    }
    ul.innerHTML = list.map(function (r) {
      return '<li>' +
        '<span class="recent-ico" aria-hidden="true">' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5.5" width="13" height="13" rx="3"/><path d="M16 10.5l5-3v9l-5-3"/></svg>' +
        '</span>' +
        '<span class="recent-main"><b>' + escapeHtml(r.room) + '</b>' +
        '<small>' + escapeHtml(r.name || '我') + (r.ts ? ' · ' + fmtAgo(r.ts) : '') + '</small></span>' +
        '<a class="btn btn-ghost btn-sm" href="' + roomUrl(cleanRoom(r.room), r.name || '') + '">重新进入</a>' +
      '</li>';
    }).join('');
  }

  /* ================= 服务状态 ================= */
  function setService(ok, rooms, users, note) {
    var led = $('#svcLed');
    led.className = 'led' + (ok ? ' on' : ' off');
    $('#svcTitle').textContent = ok ? '服务正常' : '服务暂时不可用';
    $('#svcDesc').textContent = ok
      ? (note || '会议服务运行正常，可以随时开始')
      : '暂时无法连接会议服务，请稍后点「刷新」重试';
    $('#svcRooms').textContent = ok ? String(rooms) : '--';
    $('#svcUsers').textContent = ok ? String(users) : '--';
    $('#svcState').textContent = ok ? '正常' : '异常';
    $('#svcState').style.color = ok ? 'var(--ok)' : '#E5484D';
  }

  function loadStatus() {
    var sumP = fetchJson(apiBase + '/api/v1/summaries', 3000).then(function () { return true; })
      .catch(function () { return false; });
    var streamP = fetchJson(apiBase + '/api/v1/streams/?count=100', 3000)
      .then(function (d) { return d.streams || []; }).catch(function () { return null; });
    var clientP = fetchJson(apiBase + '/api/v1/clients/?count=200', 3000)
      .then(function (d) { return d.clients || []; }).catch(function () { return null; });

    Promise.all([sumP, streamP, clientP]).then(function (res) {
      var ok = res[0], streams = res[1], clients = res[2];
      if (!ok || !streams) { setService(false); return; }
      var rooms = {};
      streams.forEach(function (s) {
        if (!s.app || s.app.indexOf('rtc-') !== 0) return;
        if (s.publish && s.publish.active) rooms[s.app.slice(4) || 'demo'] = true;
      });
      var users = (clients || []).filter(function (c) {
        var app = c && (c.app || (c.url ? String(c.url).split('/')[1] : ''));
        return app && app.indexOf('rtc-') === 0;
      }).length;
      var roomList = Object.keys(rooms);
      // /api/v1/clients 只有推流会话，仅观看的观众不会出现在里面；
      // 在线人数改用房间成员数统计，避免首页少算人。
      Promise.all(roomList.map(function (r) {
        return fetchJson(apiBase + '/api/v1/rtc/members/?app=' + encodeURIComponent('rtc-' + r), 2500)
          .then(function (d) { return d && d.code === 0 && d.members ? d.members.length : 0; })
          .catch(function () { return 0; });
      })).then(function (counts) {
        var total = counts.reduce(function (a, b) { return a + b; }, 0);
        setService(true, roomList.length, total || users);
      });
    });
  }

  $('#btnRefresh').addEventListener('click', loadStatus);

  renderRecent();
  loadStatus();
  setInterval(loadStatus, 5000);
  window.addEventListener('storage', function (e) { if (e.key === RECENT_KEY) renderRecent(); });
})();
