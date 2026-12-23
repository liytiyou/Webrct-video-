/* RTC Lab · 测试报告：展示最近一次弱网实验的阶段汇总 */
(function () {
  'use strict';
  const $ = MU.$;

  function esc(s) { return MU.escapeHtml(String(s == null ? '' : s)); }

  // 只跳过缺失/非数字的采样，不能把 0 也一起丢掉：
  // 卡死的那几秒 fps=0、质量分可能低到个位数，正是报告里最该体现的部分。
  function avg(rows, key) {
    let sum = 0, n = 0;
    rows.forEach((r) => {
      const raw = r[key];
      if (raw == null || raw === '') return;
      const v = Number(raw);
      if (isFinite(v)) { sum += v; n++; }
    });
    return n ? sum / n : 0;
  }

  function fmtTime(v) {
    if (!v) return '--';
    const d = new Date(v);
    if (isNaN(d.getTime())) return String(v);
    const p = (n) => (n < 10 ? '0' : '') + n;
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
      p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  function renderEmpty(text, sub) {
    $('#reportBody').innerHTML =
      '<div class="panel empty-panel"><b>' + esc(text) + '</b>' +
      (sub ? '<span>' + esc(sub) + '</span>' : '') +
      '<a class="button-link primary" href="weaknet.html">去跑一次弱网实验</a></div>';
    $('#reportCompare').innerHTML = '';
  }

  function renderReport(d) {
    if (!d || typeof d !== 'object') { renderEmpty('暂无测试报告', '在弱网实验里完成一次测试后，这里会显示结果。'); return; }
    const phases = d.phases || [];
    const ok = d.ok !== false && !d.error;

    const rows = phases.map((p) => {
      const ss = p.samples || [];
      const last = ss[ss.length - 1] || {};
      return {
        label: p.label || p.name || '--',
        abr: p.abr ? 'ABR' : '固定码率',
        pub: Math.round(avg(ss, 'pub_kbps')),
        sub: Math.round(avg(ss, 'sub_kbps')),
        pubLoss: avg(ss, 'pub_loss').toFixed(2),
        subLoss: avg(ss, 'sub_loss').toFixed(2),
        rtt: Math.round(avg(ss, 'rtt_ms')),
        jitter: Math.round(avg(ss, 'jitter_ms')),
        fps: Math.round(avg(ss, 'fps')),
        score: Math.round(avg(ss, 'score')),
        res: last.width && last.height ? last.width + '×' + last.height : '--',
      };
    });

    const table = rows.length
      ? '<div class="table-wrap"><table class="data-table"><thead><tr>' +
        '<th>阶段</th><th>策略</th><th>分辨率</th><th>上行 kbps</th><th>下行 kbps</th>' +
        '<th>发送丢包</th><th>接收丢包</th><th>RTT</th><th>抖动</th><th>帧率</th><th>质量分</th>' +
        '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' +
          '<td>' + esc(r.label) + '</td>' +
          '<td>' + esc(r.abr) + '</td>' +
          '<td class="num">' + esc(r.res) + '</td>' +
          '<td class="num">' + r.pub + '</td>' +
          '<td class="num">' + r.sub + '</td>' +
          '<td class="num">' + r.pubLoss + '%</td>' +
          '<td class="num">' + r.subLoss + '%</td>' +
          '<td class="num">' + r.rtt + '</td>' +
          '<td class="num">' + r.jitter + '</td>' +
          '<td class="num">' + r.fps + '</td>' +
          '<td class="num">' + r.score + '</td>' +
        '</tr>').join('') +
        '</tbody></table></div>'
      : '<div class="empty-panel in-panel"><b>报告里没有阶段数据</b><span>可能是测试中途终止，重新跑一次即可。</span></div>';

    $('#reportBody').innerHTML =
      '<section class="panel">' +
        '<header class="panel-head"><span>本次报告</span><b>' + esc(d.run_id || '--') + '</b></header>' +
        '<div class="netem-state" style="grid-template-columns:repeat(3,minmax(0,1fr))">' +
          '<div><span>开始时间</span><b>' + esc(fmtTime(d.started_at)) + '</b></div>' +
          '<div><span>结束时间</span><b>' + esc(fmtTime(d.finished_at)) + '</b></div>' +
          '<div><span>结果</span><b class="' + (ok ? 'ok-text' : 'bad-text') + '">' + (ok ? '通过' : '有错误') + '</b></div>' +
          '<div><span>弱网模式</span><b>' + (d.netem ? '经过网关' : '直连') + '</b></div>' +
          '<div><span>网关地址</span><b>' + esc(d.eip || '--') + '</b></div>' +
          '<div><span>重连次数</span><b>' + esc(d.reconnects == null ? 0 : d.reconnects) + '</b></div>' +
        '</div>' +
        (d.error ? '<p class="error" style="margin-top:10px">错误：' + esc(d.error) + '</p>' : '') +
      '</section>' +
      '<section class="panel">' +
        '<header class="panel-head"><span>阶段数据（各阶段采样均值）</span><b>' + rows.length + ' 个阶段</b></header>' +
        table +
      '</section>';

    // 弱网前后 / ABR vs 固定码率 / 卡顿与恢复
    if (window.WeaknetCompare) {
      $('#reportCompare').innerHTML = window.WeaknetCompare.render(d);
    }
  }

  async function load() {
    const badge = $('#reportBadge');
    try {
      const d = await MU.fetchJson(MEET.netemUrl('/results/latest'), { timeout: 4000 });
      badge.textContent = '已加载';
      badge.className = 'badge ok';
      renderReport(d);
    } catch (e) {
      badge.textContent = '读取失败';
      badge.className = 'badge bad';
      renderEmpty('无法读取测试报告', '弱网网关未启动或还没有生成过报告。');
    }
  }

  $('#btnReload').addEventListener('click', load);
  load();
})();
