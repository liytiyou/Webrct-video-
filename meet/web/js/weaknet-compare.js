/* 弱网对照：弱网前后性能、ABR vs 固定码率、卡顿时长与恢复时间
   数据来自弱网实验报告（每个阶段的 1 秒采样），两种页面共用：
   - lab/weaknet.html：测试结束后自动出现
   - lab/reports.html：渲染最新报告时出现 */
(function () {
  'use strict';

  function avg(rows, key) {
    let sum = 0, n = 0;
    rows.forEach((r) => {
      const v = Number(r[key]);
      if (isFinite(v) && v > 0) { sum += v; n++; }
    });
    return n ? sum / n : 0;
  }

  function stats(phase) {
    const ss = phase.samples || [];
    const n = ss.length || 1;
    let freeze = 0, run = 0, longest = 0, hasFps = false;
    ss.forEach((s) => {
      if (Number(s.fps) > 0) hasFps = true;
      if (Number(s.fps) <= 0) { freeze++; run++; if (run > longest) longest = run; }
      else run = 0;
    });
    return {
      name: phase.name,
      label: phase.label,
      profile: (phase.profile && phase.profile.name) || '--',
      lossPct: Number((phase.profile && phase.profile.loss_pct) || 0),
      abr: !!phase.abr,
      pubKbps: Math.round(avg(ss, 'pub_kbps')),
      subKbps: Math.round(avg(ss, 'sub_kbps')),
      fps: Math.round(avg(ss, 'fps')),
      score: Math.round(avg(ss, 'score')),
      subLoss: +avg(ss, 'sub_loss').toFixed(2),
      rtt: Math.round(avg(ss, 'rtt_ms')),
      jitter: Math.round(avg(ss, 'jitter_ms')),
      freezeSec: freeze,
      longestFreeze: longest,
      hasFps: hasFps,
      samples: n,
    };
  }

  /* 从某个阶段结束起，质量分连续两次 ≥70 需要多少秒；没恢复返回 null */
  function recoverySeconds(phases, fromIndex) {
    let waited = 0;
    let streak = 0;
    for (let i = fromIndex + 1; i < phases.length; i++) {
      const ss = phases[i].samples || [];
      for (let k = 0; k < ss.length; k++) {
        waited++;
        if (Number(ss[k].score) >= 70) {
          streak++;
          if (streak >= 2) return waited - 1;
        } else {
          streak = 0;
        }
      }
    }
    return null;
  }

  function analyze(report) {
    const phases = (report && report.phases) || [];
    if (phases.length < 2) return null;
    const all = phases.map(stats);
    const before = all[0];
    // 弱网后：丢包最重的阶段；同条件同时存在固定/ABR 时优先取固定，保持同策略对照
    let worstIdx = 1;
    let worstLoss = -1;
    for (let i = 1; i < all.length; i++) {
      const sameFamily = all[i].abr === before.abr;
      const scoreKey = all[i].lossPct * 10 + (sameFamily ? 1 : 0);
      if (scoreKey > worstLoss) { worstLoss = scoreKey; worstIdx = i; }
    }
    const after = all[worstIdx];

    // ABR vs 固定码率：同一网络条件（profile 名称相同）成对比较
    const pairs = [];
    const byProfile = {};
    all.forEach((s) => {
      if (!byProfile[s.profile]) byProfile[s.profile] = {};
      byProfile[s.profile][s.abr ? 'abr' : 'fixed'] = s;
    });
    Object.keys(byProfile).forEach((key) => {
      const g = byProfile[key];
      if (g.fixed && g.abr) pairs.push({ profile: key, fixed: g.fixed, abr: g.abr });
    });

    return {
      before,
      after,
      pairs,
      recoverySec: recoverySeconds(phases, worstIdx),
      totalFreeze: all.reduce((a, s) => a + s.freezeSec, 0),
    };
  }

  function fmtDelta(before, after, unit, lowerIsBetter) {
    const diff = after - before;
    if (!diff) return '<em class="delta flat">持平</em>';
    const good = lowerIsBetter ? diff < 0 : diff > 0;
    const cls = good ? 'good' : 'bad';
    const sign = diff > 0 ? '+' : '';
    if (!before) return '<em class="delta ' + cls + '">' + sign + (Math.abs(diff) < 10 ? diff.toFixed(2) : Math.round(diff)) + (unit || '') + '</em>';
    const pct = Math.round((diff / before) * 100);
    return '<em class="delta ' + cls + '">' + sign + pct + '%</em>';
  }

  /* 丢包用百分点表示，避免 0% → 8% 显示成 +489% 这种误导 */
  function fmtPp(before, after) {
    const diff = after - before;
    if (!diff) return '<em class="delta flat">持平</em>';
    return '<em class="delta ' + (diff < 0 ? 'good' : 'bad') + '">' + (diff > 0 ? '+' : '') + diff.toFixed(2) + ' pp</em>';
  }

  function metricRows(b, a) {
    const rows = [
      ['下行码率', b.subKbps + ' kbps', a.subKbps + ' kbps', fmtDelta(b.subKbps, a.subKbps, '%')],
      ['帧率', b.fps + ' fps', a.fps + ' fps', fmtDelta(b.fps, a.fps, ' fps')],
      ['质量分', String(b.score), String(a.score), fmtDelta(b.score, a.score, ' 分')],
      ['接收丢包', b.subLoss + '%', a.subLoss + '%', fmtPp(b.subLoss, a.subLoss)],
      ['RTT', b.rtt + ' ms', a.rtt + ' ms', fmtDelta(b.rtt, a.rtt, ' ms', true)],
      ['抖动', b.jitter + ' ms', a.jitter + ' ms', fmtDelta(b.jitter, a.jitter, ' ms', true)],
    ];
    return rows.map((r) => '<tr><td>' + r[0] + '</td><td class="num">' + r[1] + '</td><td class="num">' + r[2] + '</td><td>' + r[3] + '</td></tr>').join('');
  }

  function pairRows(pairs) {
    if (!pairs.length) {
      return '<tr><td class="empty" colspan="4"><b>本次报告没有可配对的 ABR / 固定码率阶段</b><span>需要在同一网络条件下各跑一档才能比较。</span></td></tr>';
    }
    return pairs.map((p) => {
      const dSub = p.fixed.subKbps ? Math.round(((p.abr.subKbps - p.fixed.subKbps) / p.fixed.subKbps) * 100) : 0;
      const dScore = p.abr.score - p.fixed.score;
      const notes = [];
      notes.push('码率 ' + (dSub > 0 ? '+' : '') + dSub + '%');
      notes.push('质量分 ' + (dScore > 0 ? '+' : '') + dScore);
      if (p.fixed.hasFps && p.abr.hasFps) {
        const dFreeze = p.abr.freezeSec - p.fixed.freezeSec;
        notes.push('卡顿 ' + (dFreeze > 0 ? '+' : '') + dFreeze + 's');
      }
      return '<tr>' +
        '<td>' + p.profile + '</td>' +
        '<td class="num">' + p.fixed.subKbps + ' kbps · ' + p.fixed.score + ' 分' +
          (p.fixed.hasFps ? ' · 卡顿 ' + p.fixed.freezeSec + 's' : '') + '</td>' +
        '<td class="num">' + p.abr.subKbps + ' kbps · ' + p.abr.score + ' 分' +
          (p.abr.hasFps ? ' · 卡顿 ' + p.abr.freezeSec + 's' : '') + '</td>' +
        '<td>' + notes.join('，') + '</td>' +
      '</tr>';
    }).join('');
  }

  function render(report) {
    const a = analyze(report);
    if (!a) return '<div class="panel empty-panel"><b>暂无可对照的数据</b><span>完成一次包含多个阶段的弱网实验后，这里会显示前后对照。</span></div>';
    const b = a.before;
    const w = a.after;
    const rec = a.recoverySec == null ? '未恢复' : a.recoverySec + ' s';
    const hasFps = b.hasFps || w.hasFps;
    const freezeVal = hasFps ? w.freezeSec + ' s' : '—';
    const freezeLong = hasFps ? w.longestFreeze + ' s' : '—';
    const freezeNote = hasFps ? (w.samples + ' 秒采样中') : '本次未采集到帧率';
    const longNote = hasFps ? '解码帧率为 0' : '本次未采集到帧率';

    return '<section class="panel compare-panel">' +
        '<header class="panel-head"><span>弱网前后对照</span><b>' + b.label + ' → ' + w.label + '</b></header>' +
        '<div class="table-wrap"><table class="data-table compare-table">' +
          '<thead><tr><th>指标</th><th>弱网前</th><th>弱网后</th><th>变化</th></tr></thead>' +
          '<tbody>' + metricRows(b, w) + '</tbody>' +
        '</table></div>' +
        '<div class="compare-kpis">' +
          '<div><span>弱网下累计卡顿</span><b>' + freezeVal + '</b><small>' + freezeNote + '</small></div>' +
          '<div><span>最长连续卡顿</span><b>' + freezeLong + '</b><small>' + longNote + '</small></div>' +
          '<div><span>网络恢复用时</span><b>' + rec + '</b><small>质量分连续 ≥70 两次</small></div>' +
        '</div>' +
      '</section>' +
      '<section class="panel compare-panel">' +
        '<header class="panel-head"><span>ABR 与固定码率对照</span><b>' + a.pairs.length + ' 组同条件对比</b></header>' +
        '<div class="table-wrap"><table class="data-table compare-table">' +
          '<thead><tr><th>网络条件</th><th>固定码率</th><th>ABR</th><th>差异</th></tr></thead>' +
          '<tbody>' + pairRows(a.pairs) + '</tbody>' +
        '</table></div>' +
      '</section>';
  }

  window.WeaknetCompare = { analyze: analyze, render: render };

  /* 弱网实验页：测试结束后自动补上对照，无需改测试流程 */
  document.addEventListener('DOMContentLoaded', function () {
    const wrap = document.getElementById('compareWrap');
    if (!wrap) return;
    let renderedFor = null;
    setInterval(function () {
      if (!window.__TEST_DONE__ || !window.__TEST_REPORT__) return;
      if (renderedFor === window.__TEST_REPORT__) return;
      renderedFor = window.__TEST_REPORT__;
      wrap.innerHTML = render(window.__TEST_REPORT__);
      wrap.classList.remove('hidden');
    }, 1200);
  });
})();
