/* 弱网治理效果：以正常网络（基线）为参照，看开启弱网后 ABR 相比固定码率的效果
   数据来自弱网实验报告（每阶段 1 秒采样），两处共用：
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
      samples: ss.length || 1,
    };
  }

  /* 进入该阶段后，质量分连续两次 ≥70 需要的秒数 */
  function climbSeconds(phase) {
    const ss = phase.samples || [];
    let waited = 0, streak = 0;
    for (let i = 0; i < ss.length; i++) {
      waited++;
      if (Number(ss[i].score) >= 70) {
        streak++;
        if (streak >= 2) return Math.max(0, waited - 1);
      } else {
        streak = 0;
      }
    }
    return null;
  }

  function analyze(report) {
    const phases = (report && report.phases) || [];
    if (phases.length < 2) return null;
    const all = phases.map(stats);

    // 基线：正常网络 + 固定码率（没有就用第一阶段）
    let baseline = all.find((s) => s.profile === 'baseline' && !s.abr) || all[0];

    // 弱网最重的一档，分别取固定码率与 ABR 的表现
    const withLoss = all.filter((s) => s.lossPct > 0);
    const pool = withLoss.length ? withLoss : all.slice(1);
    const worstLoss = Math.max.apply(null, pool.map((s) => s.lossPct));
    const atWorst = pool.filter((s) => s.lossPct === worstLoss);
    const worstFixed = atWorst.find((s) => !s.abr) || null;
    const worstAbr = atWorst.find((s) => s.abr) || all.filter((s) => s.abr).pop() || null;

    // 恢复阶段：弱网结束后回到正常网络的 ABR 阶段
    const recovery = all.length > 1 && all[all.length - 1].lossPct === 0 && all[all.length - 1].abr
      ? all[all.length - 1]
      : null;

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
      baseline: baseline,
      worstFixed: worstFixed,
      worstAbr: worstAbr,
      worstLoss: worstLoss,
      recovery: recovery,
      recoverySec: recovery ? climbSeconds(recovery) : null,
      pairs: pairs,
    };
  }

  function retention(score, base) {
    if (!base) return null;
    return Math.round((score / base) * 100);
  }

  function retCell(s, base) {
    const r = retention(s.score, base.score);
    if (r == null) return '—';
    const cls = r >= 85 ? 'good' : r >= 60 ? '' : 'bad';
    return '<em class="delta ' + cls + '">' + r + '%</em>';
  }

  function freezeCell(s) {
    return s && s.hasFps ? s.freezeSec + ' s' : '—';
  }

  function rowHtml(label, s, base, recoveryText, strong) {
    if (!s) return '';
    return '<tr' + (strong ? ' class="row-strong"' : '') + '>' +
      '<td>' + label + '</td>' +
      '<td class="num">' + s.score + '</td>' +
      '<td>' + retCell(s, base) + '</td>' +
      '<td class="num">' + s.subKbps + ' kbps</td>' +
      '<td class="num">' + (s.hasFps ? s.fps + ' fps' : '—') + '</td>' +
      '<td class="num">' + s.subLoss + '%</td>' +
      '<td class="num">' + freezeCell(s) + '</td>' +
      '<td class="num">' + (recoveryText || '—') + '</td>' +
    '</tr>';
  }

  function verdict(fixed, abr, loss, gain) {
    if (!fixed || !abr || gain == null) return '本次报告缺少同一丢包条件下的固定码率 / ABR 对照，无法判断治理效果。';
    if (gain >= 5) return 'ABR 在 ' + loss + '% 丢包下质量保留率比固定码率高 ' + gain + ' 个百分点，治理生效。';
    if (gain > 0) return 'ABR 比固定码率保留率高 ' + gain + ' 个百分点，提升有限。';
    if (gain === 0) return 'ABR 与固定码率的质量保留率持平。';
    return 'ABR 的质量保留率比固定码率低 ' + Math.abs(gain) + ' 个百分点，当前参数下未见正收益。';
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
    if (!a) return '<div class="panel empty-panel"><b>暂无可对照的数据</b><span>完成一次包含基线与弱网阶段的实验后，这里会显示治理效果。</span></div>';

    const base = a.baseline;
    const fixed = a.worstFixed;
    const abr = a.worstAbr;
    const rec = a.recovery;
    const rFixed = fixed ? retention(fixed.score, base.score) : null;
    const rAbr = abr ? retention(abr.score, base.score) : null;
    const gain = (fixed && abr) ? (rAbr - rFixed) : null;
    const gainCls = gain == null ? 'flat' : gain > 0 ? 'good' : gain < 0 ? 'bad' : 'flat';
    const gainText = gain == null ? '—' : (gain > 0 ? '+' : '') + gain + ' pp';
    const recText = a.recoverySec == null ? (rec ? '未恢复' : '—') : a.recoverySec + ' s';

    return '<section class="panel compare-panel">' +
        '<header class="panel-head"><span>弱网治理效果（以基线为 100）</span><b>' +
          base.label + ' → ' + a.worstLoss + '% 丢包</b></header>' +
        '<div class="compare-kpis">' +
          '<div><span>基线质量分</span><b>' + base.score + '</b><small>正常网络 · 固定码率</small></div>' +
          '<div><span>弱网 · 固定码率</span><b>' + (rFixed == null ? '—' : rFixed + '%') + '</b><small>质量分相对基线</small></div>' +
          '<div><span>弱网 · ABR 治理</span><b>' + (rAbr == null ? '—' : rAbr + '%') + '</b><small>质量分相对基线</small></div>' +
          '<div><span>ABR 相对固定</span><b class="' + gainCls + '">' + gainText + '</b><small>质量保留率差值</small></div>' +
        '</div>' +
        '<div class="table-wrap" style="margin-top:12px"><table class="data-table compare-table">' +
          '<thead><tr><th>场景</th><th>质量分</th><th>相对基线</th><th>下行码率</th><th>帧率</th><th>接收丢包</th><th>卡顿</th><th>恢复</th></tr></thead>' +
          '<tbody>' +
            rowHtml('基线 · 正常网络', base, base, null, false) +
            rowHtml('弱网 · 固定码率', fixed, base, null, false) +
            rowHtml('弱网 · ABR', abr, base, null, true) +
            (rec ? rowHtml('恢复 · ABR', rec, base, recText, false) : '') +
          '</tbody>' +
        '</table></div>' +
        '<p class="compare-verdict">' + verdict(fixed, abr, a.worstLoss, gain) +
          (rec
            ? (a.recoverySec == null
              ? ' 恢复阶段回到基线的 ' + retention(rec.score, base.score) + '%，但采样结束前未回到 70 分。'
              : ' 恢复阶段回到基线的 ' + retention(rec.score, base.score) + '%，用时 ' + recText + '。')
            : '') +
        '</p>' +
      '</section>' +
      '<section class="panel compare-panel">' +
        '<header class="panel-head"><span>各丢包档位：ABR vs 固定码率</span><b>' + a.pairs.length + ' 组同条件对比</b></header>' +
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
