/* 弱网治理对比：同一链路条件下「固定码率」与「本项目 ABR」的并排对照
   数据来源：弱网实验报告（每个阶段 1 秒采样）
   - lab/weaknet.html：测试结束后自动出现
   - lab/reports.html：渲染最新报告时出现 */
(function () {
  'use strict';

  function num(v, d) { return typeof v === 'number' && isFinite(v) ? v : d; }

  function stats(phase) {
    const s = phase.summary || {};
    const ss = phase.samples || [];
    const p = phase.profile || {};
    // 兼容旧报告：早期报告没有 freezeEvents / usablePct，就用采样里的 fps 推算
    const fpsZero = ss.filter((x) => Number(x.fps) <= 1).length;
    const freezeSec = num(s.freezeSec, fpsZero);
    const usable = num(s.usablePct, ss.length ? Math.round(((ss.length - fpsZero) / ss.length) * 100) : null);
    const last = ss.length ? ss[ss.length - 1] : {};
    return {
      name: phase.name,
      label: phase.label || phase.name,
      profile: p.name || '--',
      capKbps: num(p.bandwidth_kbps, 0),
      delayMs: num(p.delay_ms, 0),
      jitterMs: num(p.jitter_ms, 0),
      lossPct: num(p.loss_pct, 0),
      abr: !!phase.abr,
      score: Math.round(num(s.score, 0)),
      scoreMin: Math.round(num(s.scoreMin, 0)),
      kbps: Math.round(num(s.subKbps, 0)),
      pubKbps: Math.round(num(s.pubKbps, 0)),
      fps: Math.round(num(s.fps, 0)),
      loss: +num(s.subLossPct, 0).toFixed(1),
      rtt: Math.round(num(s.rttMs, 0)),
      jitter: Math.round(num(s.jitterMs, 0)),
      freezeSec: freezeSec,
      freezeEvents: num(s.freezeEvents, null),
      usable: usable,
      width: num(s.avgWidth, 0) || num(last.width, num(s.width, 0)),
      height: num(s.avgHeight, 0) || num(last.height, num(s.height, 0)),
      samples: ss.length || 1,
      raw: ss,
    };
  }

  /* 进入该阶段后，质量分连续两次 ≥70 需要的秒数 */
  function climbSeconds(phase) {
    const ss = (phase && (phase.raw || phase.samples)) || [];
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
    const baseline = all.find((s) => s.profile === 'baseline' && !s.abr) || all[0];

    // 同一档位（同样的延迟/抖动/丢包/带宽）下各有一组固定码率与 ABR，才构成有效对照
    const byProfile = {};
    all.forEach((s) => {
      if (!byProfile[s.profile]) byProfile[s.profile] = { name: s.profile };
      byProfile[s.profile][s.abr ? 'abr' : 'fixed'] = s;
    });
    const pairs = Object.keys(byProfile)
      .map((k) => byProfile[k])
      .filter((g) => g.fixed && g.abr)
      .map((g) => ({ name: g.name, fixed: g.fixed, abr: g.abr, capKbps: g.fixed.capKbps }))
      .filter((p) => p.capKbps > 0 || p.fixed.lossPct > 0 || p.fixed.delayMs > 0)
      .sort((a, b) => (b.capKbps || 0) - (a.capKbps || 0));

    const sum = (arr, f) => arr.reduce((a, b) => a + f(b), 0);
    const avgDeltaScore = pairs.length ? Math.round(sum(pairs, (p) => p.abr.score - p.fixed.score) / pairs.length) : null;
    const fixedFreeze = sum(pairs, (p) => p.fixed.freezeEvents || 0);
    const abrFreeze = sum(pairs, (p) => p.abr.freezeEvents || 0);
    const fixedLoss = pairs.length ? sum(pairs, (p) => p.fixed.loss) / pairs.length : null;
    const abrLoss = pairs.length ? sum(pairs, (p) => p.abr.loss) / pairs.length : null;
    const fixedUsable = pairs.length ? Math.round(sum(pairs, (p) => p.fixed.usable || 0) / pairs.length) : null;
    const abrUsable = pairs.length ? Math.round(sum(pairs, (p) => p.abr.usable || 0) / pairs.length) : null;
    const fixedFps = pairs.length ? Math.round(sum(pairs, (p) => p.fixed.fps) / pairs.length) : null;
    const abrFps = pairs.length ? Math.round(sum(pairs, (p) => p.abr.fps) / pairs.length) : null;

    const recovery = all.length > 1 && all[all.length - 1].profile === 'baseline' && all[all.length - 1].abr
      ? all[all.length - 1]
      : null;

    return {
      baseline: baseline,
      pairs: pairs,
      avgDeltaScore: avgDeltaScore,
      fixedFreeze: fixedFreeze,
      abrFreeze: abrFreeze,
      fixedLoss: fixedLoss,
      abrLoss: abrLoss,
      fixedUsable: fixedUsable,
      abrUsable: abrUsable,
      fixedFps: fixedFps,
      abrFps: abrFps,
      recovery: recovery,
      recoverySec: recovery ? climbSeconds(recovery) : null,
    };
  }

  function retention(score, base) {
    if (!base || !base.score) return null;
    return Math.round((score / base.score) * 100);
  }

  function cls(delta) {
    if (delta > 0) return 'is-good';
    if (delta < 0) return 'is-bad';
    return '';
  }

  function sceneTitle(p) {
    if (p.capKbps > 0) return '带宽上限 ' + p.capKbps + ' kbps';
    if (p.fixed.lossPct > 0) return '随机丢包 ' + p.fixed.lossPct + '%';
    return '延迟 ' + p.fixed.delayMs + 'ms';
  }

  function sceneSub(p) {
    const bits = [];
    if (p.fixed.delayMs) bits.push('单向延迟 ' + p.fixed.delayMs + 'ms');
    if (p.fixed.jitterMs) bits.push('抖动 ' + p.fixed.jitterMs + 'ms');
    if (p.fixed.lossPct) bits.push('随机丢包 ' + p.fixed.lossPct + '%');
    if (!bits.length) bits.push('无额外损伤');
    return bits.join(' · ');
  }

  function bar(label, fixedV, abrV, unit, maxV) {
    const fv = num(fixedV, 0), av = num(abrV, 0);
    const max = maxV || Math.max(fv, av, 1);
    const wf = Math.max(2, Math.min(100, Math.round((fv / max) * 100)));
    const wa = Math.max(2, Math.min(100, Math.round((av / max) * 100)));
    return '<div class="vs-bar-row">' +
      '<span class="vs-bar-cap">' + label + '</span>' +
      '<div class="vs-bar-track"><i class="is-bad" style="width:' + wf + '%"></i><em>' + fv + unit + '</em></div>' +
      '<div class="vs-bar-track"><i class="is-good" style="width:' + wa + '%"></i><em>' + av + unit + '</em></div>' +
    '</div>';
  }

  function card(s, tone) {
    const size = s.width && s.height ? s.width + '×' + s.height : '—';
    return '<div class="vs-card ' + tone + '">' +
      '<div class="vs-card-top"><span class="vs-tag">' + (s.abr ? '本项目 · ABR 治理' : '不做治理 · 固定码率') + '</span></div>' +
      '<div class="vs-score"><b>' + s.score + '</b><small>质量分</small></div>' +
      '<ul class="vs-metrics">' +
        '<li><span>无画面</span><b>' + s.freezeSec + ' / ' + s.samples + ' s</b></li>' +
        '<li><span>画面可用率</span><b>' + (s.usable == null ? '—' : s.usable + '%') + '</b></li>' +
        '<li><span>接收丢包</span><b>' + s.loss + '%</b></li>' +
        '<li><span>帧率</span><b>' + s.fps + ' fps</b></li>' +
        '<li><span>有效清晰度</span><b>' + size + '</b></li>' +
        '<li><span>实际码率</span><b>' + s.kbps + ' kbps</b></li>' +
      '</ul>' +
    '</div>';
  }

  function pairBlock(p) {
    const dScore = p.abr.score - p.fixed.score;
    const dLoss = +(p.abr.loss - p.fixed.loss).toFixed(1);
    const dUsable = (p.abr.usable || 0) - (p.fixed.usable || 0);
    return '<div class="vs-block">' +
      '<div class="vs-head"><b>' + sceneTitle(p) + '</b><span>' + sceneSub(p) + '</span>' +
        '<em class="vs-badge ' + cls(dScore) + '">' +
          (dScore > 0 ? '质量分 +' + dScore : dScore < 0 ? '质量分 ' + dScore : '质量分持平') +
        '</em></div>' +
      '<div class="vs-cols">' +
        card(p.fixed, 'is-bad') +
        '<div class="vs-mid"><i aria-hidden="true">→</i>' +
          '<b class="' + cls(dScore) + '">' + (dScore > 0 ? '+' : '') + dScore + '</b><small>分</small></div>' +
        card(p.abr, 'is-good') +
      '</div>' +
      '<div class="vs-bars">' +
        '<div class="vs-bar-head"><span></span><em>固定码率</em><em>ABR 治理</em></div>' +
        bar('质量分', p.fixed.score, p.abr.score, '', 100) +
        bar('画面可用率', p.fixed.usable, p.abr.usable, '%', 100) +
        bar('帧率', p.fixed.fps, p.abr.fps, ' fps', Math.max(p.fixed.fps, p.abr.fps, 30)) +
        bar('接收丢包', p.fixed.loss, p.abr.loss, '%', Math.max(p.fixed.loss, p.abr.loss, 5)) +
      '</div>' +
      '<p class="vs-note">丢包 ' + p.fixed.loss + '% → ' + p.abr.loss + '%（' +
        (dLoss > 0 ? '增加 ' + dLoss : '下降 ' + Math.abs(dLoss)) + ' 个百分点），画面可用率 ' +
        (p.fixed.usable == null ? '—' : p.fixed.usable + '%') + ' → ' +
        (p.abr.usable == null ? '—' : p.abr.usable + '%') +
        (dUsable > 0 ? '（+' + dUsable + ' 个百分点）' : '') + '。</p>' +
    '</div>';
  }

  function summaryKpis(a) {
    const gain = a.avgDeltaScore;
    const lossCut = a.fixedLoss > 0 ? Math.round(((a.fixedLoss - a.abrLoss) / a.fixedLoss) * 100) : null;
    return '<div class="vs-kpis">' +
      '<div><span>平均质量分</span><b class="' + cls(gain) + '">' + (gain > 0 ? '+' : '') + gain + '</b>' +
        '<small>固定码率 → ABR 治理</small></div>' +
      '<div><span>画面可用率</span><b class="range ' + cls((a.abrUsable || 0) - (a.fixedUsable || 0)) + '">' +
        (a.fixedUsable == null ? '—' : a.fixedUsable + '% → ' + a.abrUsable + '%') + '</b>' +
        '<small>有画面在动的秒数占比</small></div>' +
      '<div><span>接收丢包</span><b class="' + cls(-(a.fixedLoss || 0) + (a.abrLoss || 0)) + '">' +
        (lossCut == null ? '—' : (lossCut >= 0 ? '-' + lossCut + '%' : '+' + Math.abs(lossCut) + '%')) + '</b>' +
        '<small>' + (a.fixedLoss || 0).toFixed(1) + '% → ' + (a.abrLoss || 0).toFixed(1) + '%</small></div>' +
      '<div><span>平均帧率</span><b class="range ' + cls((a.abrFps || 0) - (a.fixedFps || 0)) + '">' +
        (a.fixedFps == null ? '—' : a.fixedFps + ' → ' + a.abrFps + ' fps') + '</b>' +
        '<small>接收端实际解码帧率</small></div>' +
    '</div>';
  }

  function verdict(a) {
    if (!a.pairs.length) {
      return '本次报告缺少同条件下的固定码率 / ABR 对照，无法判断治理效果。需要在同一档网络下各跑一段。';
    }
    const gain = a.avgDeltaScore;
    const worst = a.pairs[0];
    if (gain > 0) {
      return a.pairs.length + ' 档带宽受限场景里，ABR 平均把质量分提高 ' + gain + ' 分；' +
        '在 ' + sceneTitle(worst) + ' 下画面可用率从 ' +
        (worst.fixed.usable == null ? '—' : worst.fixed.usable + '%') + ' 提升到 ' +
        (worst.abr.usable == null ? '—' : worst.abr.usable + '%') +
        '（' + worst.fixed.fps + ' fps → ' + worst.abr.fps + ' fps）。' +
        '原因是被动传输会把固定码率硬塞进窄链路，ABR 主动把码率/分辨率降到可用带宽以内。';
    }
    if (gain === 0) return 'ABR 与固定码率的质量分持平，当前档位下治理没有带来正收益。';
    return 'ABR 的质量分比固定码率低 ' + Math.abs(gain) + ' 分，当前参数下未见正收益，需要检查档位策略。';
  }

  function render(report) {
    const a = analyze(report);
    if (!a || !a.pairs.length) {
      return '<div class="panel empty-panel"><b>暂无可对照的数据</b><span>完成一次包含带宽受限阶段的实验后，这里会显示固定码率与 ABR 的并排对比。</span></div>';
    }
    const rec = a.recovery;
    const recText = a.recoverySec == null ? (rec ? '未在采样窗口内恢复' : '—') : a.recoverySec + ' s 回到 70 分以上';
    return '<section class="panel compare-panel">' +
        '<header class="panel-head"><span>弱网治理效果</span><b>同链路条件 · 固定码率 vs 本项目 ABR</b></header>' +
        summaryKpis(a) +
        a.pairs.map(pairBlock).join('') +
        '<p class="compare-verdict">' + verdict(a) +
          (rec ? ' 网络恢复后 ABR 用 ' + recText + '，回到 ' + rec.score + ' 分。' : '') +
        '</p>' +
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
