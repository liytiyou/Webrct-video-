/* 会议录制：面向参会者的回放列表 */
(function () {
  'use strict';
  const $ = MU.$;
  const state = { items: [], hls: null, current: null };

  function esc(s) { return MU.escapeHtml(String(s == null ? '' : s)); }

  function fmtClock(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function roomOf(url) {
    const m = /\/dvr\/rtc-([^/]+)\//.exec(url || '');
    return m ? m[1] : '';
  }

  function tsOf(str) {
    const t = Date.parse(String(str || '').replace(' ', 'T'));
    return isFinite(t) ? t : 0;
  }

  /* 录制时长：优先用服务端记录，其次按码率估算，避免卡片全是“--” */
  function durationOf(it) {
    if (it.duration > 0) return { sec: it.duration, rough: false };
    if (it.size > 0 && it.kbps > 0) return { sec: it.size * 8 / (it.kbps * 1000), rough: true };
    return null;
  }

  async function loadIndex(url) {
    try {
      const d = await MU.fetchJson(url, { timeout: 4000 });
      return d.items || [];
    } catch (e) {
      return [];
    }
  }

  function buildItems(dvr, vod) {
    const list = [];
    dvr.forEach((m) => {
      list.push({
        kind: 'dvr',
        title: '会议 ' + (roomOf(m.url) || '回放'),
        time: m.mtime,
        ts: tsOf(m.mtime),
        duration: durationOf(m),
        participants: m.participants || null,
        url: m.url,
        size: m.size,
        quality: m.variantLabel || '原画',
        name: m.name,
      });
    });
    vod.forEach((m) => {
      list.push({
        kind: 'vod',
        title: m.name || '会议回放',
        time: m.created,
        ts: tsOf(m.created),
        duration: m.duration > 0 ? durationOf(m) : null,
        participants: m.participants || null,
        url: m.master,
        size: m.size,
        quality: '多码率',
        name: m.name,
      });
    });
    list.sort((a, b) => b.ts - a.ts);
    return list;
  }

  function thumb(title) {
    return '<span class="rec-thumb-title">' + esc(title) + '</span>' +
      '<span class="rec-badge">已结束</span>' +
      '<span class="rec-play" aria-hidden="true">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8.6l5.2 3.4-5.2 3.4z" fill="currentColor" stroke="none"/></svg>' +
      '</span>';
  }

  function detailHtml(it) {
    const dur = it.duration ? (it.duration.rough ? '约 ' : '') + fmtClock(it.duration.sec) : '—';
    const isVod = it.kind === 'vod';
    return '<details class="rec-detail">' +
      '<summary>录制详情</summary>' +
      '<div class="detail-grid">' +
        '<div><span>原画</span><b>' + (isVod ? '支持' : '✓') + '</b></div>' +
        '<div><span>标清</span><b>' + (isVod ? '支持' : '—') + '</b></div>' +
        '<div><span>流畅</span><b>' + (isVod ? '支持' : '—') + '</b></div>' +
        '<div><span>文件大小</span><b>' + esc(MU.fmtBytes(it.size || 0)) + '</b></div>' +
        '<div><span>录制时长</span><b>' + dur + '</b></div>' +
        '<div><span>编码格式</span><b>未记录</b></div>' +
      '</div>' +
      '<p class="detail-file">文件名 <span class="mono">' + esc(it.name) + '</span></p>' +
    '</details>';
  }

  function cardHtml(it, idx) {
    const parts = [];
    if (it.time) parts.push('<span>' + esc(it.time) + '</span>');
    if (it.duration) parts.push('<span>' + (it.duration.rough ? '约 ' : '') + fmtClock(it.duration.sec) + '</span>');
    parts.push('<span>参与人数 ' + (it.participants ? esc(it.participants) + ' 人' : '—') + '</span>');
    const options = it.kind === 'vod'
      ? '<option value="-1">自动</option>'
      : '<option value="0">原画</option>';
    return '<article class="rec-card" data-idx="' + idx + '">' +
      '<button class="rec-thumb" type="button" data-play="' + idx + '" aria-label="播放 ' + esc(it.title) + '">' + thumb(it.title) + '</button>' +
      '<div class="rec-body">' +
        '<h3>' + esc(it.title) + '</h3>' +
        '<div class="rec-meta">' + parts.join('<i class="dot-sep" aria-hidden="true">·</i>') + '</div>' +
        '<div class="rec-actions">' +
          '<button class="btn btn-primary btn-sm" type="button" data-play="' + idx + '">播放</button>' +
          '<label class="rec-quality">清晰度<select data-q="' + idx + '">' + options + '</select></label>' +
        '</div>' +
        detailHtml(it) +
      '</div>' +
    '</article>';
  }

  function render() {
    const box = $('#recList');
    if (!state.items.length) {
      box.innerHTML =
        '<div class="rec-empty">' +
          '<b>还没有录制</b>' +
          '<p>进入会议并开始通话，结束后这里会自动出现可回放的录制。</p>' +
          '<a class="btn btn-primary btn-sm" href="index.html#quickJoin">去开会</a>' +
        '</div>';
      return;
    }
    box.innerHTML = state.items.map(cardHtml).join('');
  }

  /* ================= 播放 ================= */
  function qualitySelect() { return $('#playerQuality'); }

  function setPlayerSub(it) {
    const bits = [];
    if (it.time) bits.push(it.time);
    if (it.duration) bits.push((it.duration.rough ? '约 ' : '') + fmtClock(it.duration.sec));
    bits.push(it.kind === 'vod' ? '多码率回放' : '原画录制');
    $('#playerSub').textContent = bits.join(' · ');
  }

  function destroyHls() {
    if (state.hls) {
      try { state.hls.destroy(); } catch (e) {}
      state.hls = null;
    }
  }

  function openPlayer(it, quality) {
    state.current = it;
    $('#playerTitle').textContent = it.title;
    setPlayerSub(it);
    $('#playerMeta').textContent = (it.size ? MU.fmtBytes(it.size) : '');
    $('#playerHint').textContent = '';
    const v = $('#playerVideo');
    const sel = qualitySelect();
    sel.innerHTML = '';
    destroyHls();
    v.removeAttribute('src');
    v.load();

    if (it.kind === 'vod') {
      sel.innerHTML = '<option value="-1">自动</option>';
      sel.disabled = false;
      if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls();
        state.hls = hls;
        hls.loadSource(it.url);
        hls.attachMedia(v);
        hls.on(window.Hls.Events.MANIFEST_PARSED, function (_, data) {
          const levels = (data && data.levels) || hls.levels || [];
          let html = '<option value="-1">自动</option>';
          levels.forEach(function (lv, i) {
            const label = lv.height ? lv.height + 'p' : '档位 ' + (i + 1);
            html += '<option value="' + i + '">' + label + '</option>';
          });
          sel.innerHTML = html;
          v.play().catch(function () {});
        });
        hls.on(window.Hls.Events.ERROR, function (_, data) {
          if (data && data.fatal) $('#playerHint').textContent = '回放加载失败，请稍后重试';
        });
      } else {
        v.src = it.url;
        v.play().catch(function () {});
      }
    } else {
      sel.innerHTML = '<option value="0">原画</option>';
      sel.disabled = true;
      v.src = it.url;
      v.play().catch(function () {
        $('#playerHint').textContent = '点击播放按钮开始回放';
      });
    }
    if (quality !== undefined && quality >= 0 && it.kind === 'vod' && state.hls) {
      state.hls.currentLevel = Number(quality);
    }
    $('#playerModal').classList.remove('hidden');
  }

  function closePlayer() {
    $('#playerModal').classList.add('hidden');
    const v = $('#playerVideo');
    try { v.pause(); } catch (e) {}
    destroyHls();
    v.removeAttribute('src');
    v.load();
  }

  /* ================= 事件 ================= */
  document.addEventListener('click', function (e) {
    const play = e.target.closest('[data-play]');
    if (play) {
      const idx = Number(play.dataset.play);
      const it = state.items[idx];
      if (!it) return;
      const sel = document.querySelector('[data-q="' + idx + '"]');
      openPlayer(it, sel ? Number(sel.value) : undefined);
      return;
    }
    if (e.target.closest('#btnPlayerClose')) closePlayer();
    if (e.target === $('#playerModal')) closePlayer();
  });

  document.addEventListener('change', function (e) {
    const sel = e.target.closest('#playerQuality');
    if (!sel || !state.hls) return;
    state.hls.currentLevel = Number(sel.value);
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !$('#playerModal').classList.contains('hidden')) closePlayer();
  });

  async function load() {
    const [dvr, vod] = await Promise.all([
      loadIndex('/dvr/index.json'),
      loadIndex('/vod/index.json'),
    ]);
    state.items = buildItems(dvr, vod).slice(0, 40);
    render();
  }

  $('#btnReload').addEventListener('click', load);
  load();
})();
