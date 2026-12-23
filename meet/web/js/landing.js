(function () {
  'use strict';

  /* 服务地址统一来自 js/config.js，避免这里再抄一份端口逻辑 */
  var q = new URLSearchParams(location.search);
  var DEFAULT_ROOM = (window.MEET && MEET.defaultRoom) || 'demo';
  var apiBase = (window.MEET && MEET.apiBase) || (location.protocol + '//' + location.hostname + ':11985');


  /* ================= 小工具 ================= */
  function $(sel) { return document.querySelector(sel); }
  function $all(sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); }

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


  /* ================= 加入会议 ================= */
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
    var name = qName.value.trim() || 'guest';
    var room = (qRoom.value.trim() || 'demo').replace(/[^\w-]/g, '').slice(0, 24) || 'demo';
    var u = new URL('room.html', location.href);
    u.searchParams.set('room', room);
    u.searchParams.set('name', name);
    if (q.get('netem') === '1') u.searchParams.set('netem', '1');
    location.href = u.toString();
  });

  /* ================= 服务状态 + 会议列表 ================= */
  function setPill(state, text) {
    var pill = $('#statusPill');
    if (!pill) return;
    pill.classList.remove('on', 'off');
    if (state === true) pill.classList.add('on');
    else if (state === false) pill.classList.add('off');
    $('#statusText').textContent = text;
  }

  function renderRooms(rooms, unavailable) {
    var ul = $('#roomList');
    if (!ul) return;
    if (unavailable) {
      ul.innerHTML = '<li class="empty">暂时无法获取会议列表，请稍后点「刷新」</li>';
      return;
    }
    if (!rooms.size) {
      ul.innerHTML = '<li class="empty">当前没有进行中的会议，在上方输入房间号即可开始</li>';
      return;
    }
    var html = '';
    rooms.forEach(function (r) {
      html += '<li>' +
        '<span class="room-dot" aria-hidden="true"></span>' +
        '<span class="name">' + escapeHtml(r.room) + '</span>' +
        '<small>' + r.members + ' 人在线</small>' +
        '<a class="join-link" href="room.html?room=' + encodeURIComponent(r.room) + '&name=guest">进入 →</a>' +
      '</li>';
    });
    ul.innerHTML = html;
  }

  function loadStatus() {
    var srsP = fetchJson(apiBase + '/api/v1/summaries', 3000).then(function () { return true; }).catch(function () { return false; });
    var streamsP = fetchJson(apiBase + '/api/v1/streams/?count=100', 3000).then(function (data) {
      return (data.streams || []).filter(function (s) { return s.publish && s.publish.active; });
    }).catch(function () { return null; });

    return Promise.all([srsP, streamsP]).then(function (res) {
      var srsOk = res[0], list = res[1];
      if (list) {
        var rooms = new Map();
        list.forEach(function (s) {
          if (!s.app || s.app.indexOf('rtc-') !== 0) return;
          var room = s.app.slice(4) || 'demo';
          var rec = rooms.get(room) || { room: room, members: 0 };
          rec.members++;
          rooms.set(room, rec);
        });
        renderRooms(rooms, false);
        if (srsOk) {
          setPill(true, rooms.size ? '服务正常 · ' + rooms.size + ' 场会议进行中' : '服务正常 · 当前没有进行中的会议');
        } else {
          setPill(false, '服务暂时不可用，请稍后再试');
        }
      } else {
        renderRooms(new Map(), true);
        setPill(false, '服务暂时不可用，请稍后再试');
      }
    });
  }

  $('#btnRefresh').addEventListener('click', function () { loadStatus(); });

  loadStatus();
  setInterval(loadStatus, 4000);
})();