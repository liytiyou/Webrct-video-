/* 弱网自动化测试：固定码率 vs ABR 治理，在相同弱网条件下采样对比 */
(function () {
  const q = new URLSearchParams(location.search);
  const $ = MU.$;
  const RUN_ID = (q.get('run') || new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)).replace(/[^\w.-]/g, '');
  const APP = 'rtc-netlab';
  const STREAM = 'pub-' + RUN_ID;
  const USE_NETEM = q.get('netem') === '1';
  const EIP = USE_NETEM ? MU.netemEip(MEET.netemUdpPort) : '';
  const FORCED_SECONDS = Number(q.get('seconds') || 0);

  /* 对照组码率：与 ABR 最高档一致。720p 采集下真实编码码率在 1~2.5Mbps，
     所以给链路加带宽上限后，固定码率一定会超出可用带宽，ABR 才有发挥空间。
     —— 随机丢包（不卡带宽）不是 ABR 能解决的问题，故不作为主场景。 */
  const FIXED_KBPS = 2500;

  const PROFILES = {
    baseline: { name: 'baseline', delay_ms: 0, jitter_ms: 0, loss_pct: 0, bandwidth_kbps: 0 },
    // 带宽受限两档：上限远低于固定码率目标，链路越窄差距越大
    cap600: { name: 'cap600', delay_ms: 60, jitter_ms: 15, loss_pct: 0.5, bandwidth_kbps: 600 },
    cap300: { name: 'cap300', delay_ms: 80, jitter_ms: 20, loss_pct: 1, bandwidth_kbps: 300 },
  };

  const PLAN = [
    { name: 'baseline', profile: PROFILES.baseline, abr: false, seconds: 6, settle: 3.0, label: '正常网络 / 固定码率' },
    { name: 'cap600-raw', profile: PROFILES.cap600, abr: false, seconds: 10, settle: 5.0, label: '600kbps 带宽 / 固定码率' },
    { name: 'cap600-abr', profile: PROFILES.cap600, abr: true, seconds: 10, settle: 6.0, label: '600kbps 带宽 / ABR' },
    { name: 'cap300-raw', profile: PROFILES.cap300, abr: false, seconds: 10, settle: 5.0, label: '300kbps 带宽 / 固定码率' },
    { name: 'cap300-abr', profile: PROFILES.cap300, abr: true, seconds: 10, settle: 6.0, label: '300kbps 带宽 / ABR' },
    { name: 'recovery', profile: PROFILES.baseline, abr: true, seconds: 6, settle: 4.0, label: '恢复 / ABR' },
  ];

  const t = {
    running: false,
    finished: false,
    media: null,
    pub: null,
    sub: null,
    pubSampler: null,
    subSampler: null,
    abr: null,
    events: [],
    phases: [],
    reconnects: 0,
    report: null,
    stopSynthetic: null,
    startedAt: new Date(),
  };

  function trace(msg) {
    try {
      if (window.dump) window.dump('[meet] ' + msg + '\n');
    } catch (e) {}
  }
  window.__MEET_TRACE__ = trace;

  function log(msg, type) {
    const line = '[' + MU.timeText() + '] ' + msg;
    const pre = $('#testLog');
    pre.textContent += line + '\n';
    if (pre.textContent.length > 20000) pre.textContent = pre.textContent.slice(-15000);
    pre.scrollTop = pre.scrollHeight;
    t.events.push({ t: Date.now(), type: type || 'info', msg });
    console.log(line);
    try {
      if (window.dump) window.dump('[meet] ' + line + '\n');
    } catch (e) {}
  }

  function setPhase(name) {
    $('#phaseName').textContent = name;
  }

  function setProgress(p) {
    $('#progressBar').style.width = Math.max(0, Math.min(100, p)) + '%';
  }

  function avg(arr) {
    if (!arr.length) return 0;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }

  function p95(arr) {
    if (!arr.length) return 0;
    const a = arr.slice().sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor(a.length * 0.95))];
  }

  async function postJson(url, data) {
    return MU.fetchJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
      timeout: 5000,
    });
  }

  async function setProfile(profile) {
    if (!USE_NETEM) return false;
    try {
      await postJson(MEET.netemUrl('/profile'), profile);
      return true;
    } catch (e) {
      log('设置弱网档位失败：' + e.message, 'error');
      return false;
    }
  }

  async function waitConnected(pc, timeoutMs) {
    if (pc.connectionState === 'connected') return true;
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        pc.removeEventListener('connectionstatechange', check);
        clearTimeout(timer);
        resolve(v);
      };
      const check = () => {
        if (pc.connectionState === 'connected') finish(true);
        else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') finish(false);
      };
      pc.addEventListener('connectionstatechange', check);
      const timer = setTimeout(() => finish(pc.connectionState === 'connected'), timeoutMs || 15000);
    });
  }

  async function waitStreamVisible(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const data = await MU.fetchJson(MEET.apiBase + '/api/v1/streams/?count=100', { timeout: 2500 });
        const found = (data.streams || []).find((s) => s.app === APP && s.name === STREAM && s.publish && s.publish.active);
        if (found) return true;
      } catch (e) {}
      await MU.sleep(300);
    }
    return false;
  }

  // 无头浏览器不一定有真实摄像头帧，用 Canvas 合成动态画面，保证编码器有稳定负载。
  function createSyntheticVideo() {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const ctx = canvas.getContext('2d');
    const t0 = performance.now();
    let n = 0;
    const draw = () => {
      const W = canvas.width;
      const H = canvas.height;
      const t = (performance.now() - t0) / 1000;
      const g = ctx.createLinearGradient(0, 0, W, H);
      g.addColorStop(0, 'hsl(' + ((t * 24) % 360) + ' 55% 16%)');
      g.addColorStop(1, 'hsl(' + ((t * 24 + 140) % 360) + ' 60% 10%)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);

      for (let i = 0; i < 9; i++) {
        const x = W / 2 + Math.cos(t * 0.9 + i) * (W * 0.19 + i * W * 0.028);
        const y = H / 2 + Math.sin(t * 1.3 + i * 0.7) * (H * 0.17 + i * H * 0.022);
        ctx.beginPath();
        ctx.arc(x, y, (H * 0.04 + (i % 4) * H * 0.02) | 0 || 6, 0, Math.PI * 2);
        ctx.fillStyle = 'hsla(' + ((t * 40 + i * 38) % 360) + ' 85% 58% / 0.55)';
        ctx.fill();
      }

      // 噪点用固定伪随机序列并随时间缓慢漂移：保留纹理让码率不至于过低，
      // 但避免每帧全新随机噪声，否则软件编码器的运动估计会打满导致掉帧。
      const dots = Math.round((W * H) / 3600);
      for (let i = 0; i < dots; i++) {
        const seed = (i * 2654435761) % 4294967296;
        const dx = ((seed % 1000) / 1000) * W;
        const dy = (((seed >> 10) % 1000) / 1000) * H;
        const x = (dx + Math.sin(t * 0.35 + i) * 6 + W) % W;
        const y = (dy + Math.cos(t * 0.28 + i) * 6 + H) % H;
        ctx.fillStyle = 'rgba(255,255,255,0.06)';
        ctx.fillRect(x, y, 2, 2);
      }

      ctx.fillStyle = 'rgba(3, 7, 14, 0.65)';
      ctx.fillRect(12, 12, Math.min(W - 24, 330), 30);
      ctx.fillStyle = '#7ee7f5';
      ctx.font = '15px ui-monospace, monospace';
      ctx.fillText('SRS MEET SYNTHETIC ' + String(n).padStart(5, '0') + ' ' + t.toFixed(1) + 's', 20, 33);
      n++;
    };

    draw();
    canvas.style.cssText =
      'position:fixed;left:10px;bottom:10px;width:192px;height:108px;z-index:99;' +
      'border:1px solid rgba(34,211,238,.6);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.5)';
    document.body.appendChild(canvas);

    // 先让浏览器按固定帧率自己采样。无头环境没有合成器刷新，
    // captureStream(0) + requestFrame 会被媒体管线大量合并，实测只有约 11fps。
    let stream = canvas.captureStream(24);
    let track = stream.getVideoTracks()[0];
    let mode = 'captureStream24';
    if (!track) {
      stream = canvas.captureStream(0);
      track = stream.getVideoTracks()[0];
      mode = 'requestFrame';
    }
    trace('synthetic canvas capture mode=' + mode);

    const tick = () => {
      draw();
      if (mode === 'requestFrame' && track && typeof track.requestFrame === 'function') {
        track.requestFrame();
      }
    };
    tick();
    const timer = setInterval(tick, 1000 / 24);
    if (track) track.contentHint = 'motion';
    return {
      stream,
      // Canvas 采集不支持 applyConstraints 改分辨率，ABR 降档时直接改画布尺寸，
      // 这样编码器输出的分辨率会真实下降，而不是只压码率。
      resize: (w, h) => {
        if (!w || !h || (canvas.width === w && canvas.height === h)) return;
        canvas.width = w;
        canvas.height = h;
        draw();
        if (mode === 'requestFrame' && track && typeof track.requestFrame === 'function') track.requestFrame();
      },
      stop: () => {
        clearInterval(timer);
        stream.getTracks().forEach((tr) => tr.stop());
        canvas.remove();
      },
    };
  }

  async function connect() {
    setPhase('准备媒体（摄像头 / 合成画面 + 麦克风）');
    log('run_id=' + RUN_ID + ' app=' + APP + ' stream=' + STREAM + ' netem=' + USE_NETEM + (EIP ? ' eip=' + EIP : ''));

    // 优先用摄像头（无头环境即虚拟摄像头）。它的采集时钟独立于页面合成器，
    // 帧率稳定；只有拿不到摄像头时才回退到 Canvas 合成画面。
    let synth = null;
    t.media = new MediaStream();
    try {
      const cam = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } },
      });
      cam.getTracks().forEach((tr) => t.media.addTrack(tr));
      log('摄像头/麦克风就绪（虚拟设备或真实设备）', 'good');
    } catch (e) {
      log('摄像头不可用，改用合成画面：' + (e.message || e.name), 'warn');
      synth = createSyntheticVideo();
      t.stopSynthetic = synth.stop;
      synth.stream.getVideoTracks().forEach((tr) => t.media.addTrack(tr));
      try {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        mic.getAudioTracks().forEach((tr) => t.media.addTrack(tr));
        log('音频轨就绪（虚拟麦克风或真实设备）', 'good');
      } catch (err) {
        log('麦克风不可用，仅推送合成视频：' + (err.message || err.name), 'warn');
      }
    }
    $('#localVideo').srcObject = t.media;
    const vt = t.media.getVideoTracks()[0];
    log('媒体轨：' + t.media.getTracks().map((x) => x.kind).join('+') +
      (vt ? ' · video=' + vt.readyState + ' ' + JSON.stringify(vt.getSettings()) : ''), 'good');

    setPhase('WHIP 推流');
    t.pub = await SrsRtc.publish({
      baseUrl: MEET.rtcBase,
      app: APP,
      stream: STREAM,
      mediaStream: t.media,
      maxBitrate: 1200000,
      candidatePort: USE_NETEM ? MEET.netemUdpPort : 0,
      onState: (s) => {
        trace('pub state ' + s.connectionState + '/' + s.iceConnectionState + '/' + s.iceGatheringState);
        if (s.connectionState === 'failed') {
          t.reconnects++;
          log('发布端 ICE failed', 'warn');
        }
      },
    });
    t.pubSampler = new Metrics.StatsSampler(t.pub.pc, 'pub', 'pub');
    t.abr = new Governance.AdaptiveController({
      sender: t.pub.videoSender,
      track: t.media.getVideoTracks()[0],
      onEvent: (ev) => {
        if (ev.type === 'abr') log('ABR L' + ev.level + ' ' + ev.kbps + 'kbps ' + ev.width + 'x' + ev.height + '@' + ev.fps + ' ' + ev.reason);
      },
      onUpdate: (ss) => {
        // 合成画面没有真实采集设备，用画布尺寸模拟 ABR 的分辨率降级；
        // 摄像头由 governance 里的 applyConstraints 直接降分辨率。
        if (synth) synth.resize(ss.width, ss.height);
      },
    });
    t.abr.disable(FIXED_KBPS);
    if (!(await waitConnected(t.pub.pc, 15000))) throw new Error('发布端未连接');
    log('发布端已连接', 'good');

    setPhase('等待流注册 / WHEP 拉流');
    const visible = await waitStreamVisible(6000);
    if (!visible) log('SRS API 暂未看到流，仍然尝试 WHEP', 'warn');

    let lastErr = null;
    for (let i = 0; i < 12; i++) {
      try {
        t.sub = await SrsRtc.play({
          baseUrl: MEET.rtcBase,
          app: APP,
          stream: STREAM,
          candidatePort: USE_NETEM ? MEET.netemUdpPort : 0,
          onState: (s) => {
            trace('sub state ' + s.connectionState + '/' + s.iceConnectionState + '/' + s.iceGatheringState);
            if (s.connectionState === 'failed') {
              t.reconnects++;
              log('订阅端 ICE failed', 'warn');
            }
          },
          onTrack: (stream) => {
            $('#remoteVideo').srcObject = stream;
          },
        });
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        await MU.sleep(500);
      }
    }
    if (!t.sub) throw new Error('WHEP 拉流失败：' + (lastErr && (lastErr.status || lastErr.message)));
    t.subSampler = new Metrics.StatsSampler(t.sub.pc, 'sub', 'sub');
    if (!(await waitConnected(t.sub.pc, 15000))) throw new Error('订阅端未连接');
    log('订阅端已连接', 'good');
    await MU.sleep(1500);
  }

  async function sampleOnce(phaseSamples) {
    const [ps, ss] = await Promise.all([t.pubSampler.sample(), t.subSampler.sample()]);
    if (ps) {
      $('#tPubKbps').textContent = MU.fmtKbps(ps.bitrate);
      $('#tPubLoss').textContent = MU.fmtPct(ps.lossPct);
    }
    if (ss) {
      $('#tSubKbps').textContent = MU.fmtKbps(ss.bitrate);
      $('#tSubLoss').textContent = MU.fmtPct(ss.lossPct);
      $('#tRtt').textContent = MU.fmtMs(ss.rttMs);
      $('#tScore').textContent = String(ss.score);
      t.abr.update(ss);
    }
    const snap = t.abr.snapshot();
    $('#tAbr').textContent = snap.enabled ? 'L' + snap.level + ' / ' + snap.kbps + 'k' : '固定 ' + snap.kbps + 'k';
    $('#tReconnect').textContent = String(t.reconnects);
    phaseSamples.push({ pub: ps, sub: ss, abr: snap });
  }

  function summarize(samples) {
    const pub = samples.map((x) => x.pub).filter(Boolean);
    const sub = samples.map((x) => x.sub).filter(Boolean);
    const rtts = sub.map((s) => s.rttMs).filter((v) => v > 0);
    const pick = (arr, f) => avg(arr.map(f));
    // 卡顿：既有 WebRTC 统计的冻结事件（freezeCount 增量），也有“这一秒完全没有新帧”的秒数。
    // 两个口径都留着：前者衡量播放端卡了多少次，后者衡量用户实际看到“画面不动”的时长。
    const freezeEvents = Math.round(sub.reduce((a, s) => a + (s.freezes || 0), 0));
    const freezeSec = sub.filter((s) => s.fps <= 1).length;
    const secs = sub.length || 1;
    const sized = sub.filter((s) => s.width > 0 && s.height > 0);
    return {
      pubKbps: Math.round(pick(pub, (s) => s.bitrate)),
      subKbps: Math.round(pick(sub, (s) => s.bitrate)),
      pubLossPct: +pick(pub, (s) => s.lossPct).toFixed(2),
      subLossPct: +pick(sub, (s) => s.lossPct).toFixed(2),
      subLossP95: +p95(sub.map((s) => s.lossPct)).toFixed(2),
      rttMs: Math.round(avg(rtts)),
      rttP95: Math.round(p95(rtts)),
      jitterMs: Math.round(pick(sub, (s) => s.jitterMs)),
      fps: Math.round(pick(sub, (s) => s.fps)),
      score: Math.round(pick(sub, (s) => s.score)),
      scoreMin: Math.round(Math.min.apply(null, sub.map((s) => s.score).concat([100]))),
      freezeEvents: freezeEvents,
      freezeSec: freezeSec,
      // 画面可用率：这一阶段里“有画面在动”的秒数占比，比单纯看质量分更直观
      usablePct: Math.round(((secs - freezeSec) / secs) * 100),
      avgWidth: sized.length ? Math.round(pick(sized, (s) => s.width)) : 0,
      avgHeight: sized.length ? Math.round(pick(sized, (s) => s.height)) : 0,
      width: sub.length ? sub[sub.length - 1].width : 0,
      height: sub.length ? sub[sub.length - 1].height : 0,
      abrLevel: samples.length ? samples[samples.length - 1].abr.level : 0,
      abrKbps: samples.length ? samples[samples.length - 1].abr.kbps : 0,
      abrEnabled: samples.length ? samples[samples.length - 1].abr.enabled : false,
      // 编码受限原因：区分是带宽不足还是本机 CPU 编码能力不足，排查帧率下降时最关键。
      limit: dominantLimit(pub),
      samples: samples.length,
    };
  }

  function dominantLimit(list) {
    const count = {};
    list.forEach((s) => {
      const k = (s && s.qualityLimitationReason) || 'none';
      count[k] = (count[k] || 0) + 1;
    });
    let best = 'none';
    Object.keys(count).forEach((k) => {
      if (count[k] > (count[best] || 0)) best = k;
    });
    return best;
  }

  function renderRow(phase, summary) {
    const tb = $('#resultTable tbody');
    const tr = MU.el('tr');
    tr.innerHTML =
      '<td>' + MU.escapeHtml(phase.name) + '</td>' +
      '<td>' + MU.escapeHtml(phase.profile.name) + '</td>' +
      '<td>' + (phase.abr ? '开' : '关') + '</td>' +
      '<td>' + summary.pubKbps + '</td>' +
      '<td>' + summary.subKbps + '</td>' +
      '<td>' + summary.pubLossPct.toFixed(1) + '%</td>' +
      '<td>' + summary.subLossPct.toFixed(1) + '%</td>' +
      '<td>' + summary.rttMs + 'ms</td>' +
      '<td>' + summary.jitterMs + 'ms</td>' +
      '<td>' + summary.fps + '</td>' +
      '<td>' + summary.score + '</td>' +
      '<td>' + summary.freezeSec + ' s</td>' +
      '<td>' + summary.usablePct + '%</td>' +
      '<td>' + t.reconnects + '</td>';
    tb.appendChild(tr);
  }

  async function runPhase(phase, index) {
    setPhase(phase.label);
    log('=== 阶段 ' + (index + 1) + '/' + PLAN.length + '：' + phase.label + ' ===');
    if (phase.abr) {
      t.abr.enable();
      log('ABR 开启（起始 L1 / ' + Governance.LADDER[1].kbps + 'kbps），等待收敛');
    } else {
      t.abr.disable(FIXED_KBPS);
      log('ABR 关闭，固定 ' + FIXED_KBPS + 'kbps');
    }
    await setProfile(phase.profile);
    await MU.sleep(phase.settle * 1000);
    // 先空采一次：否则 settle 的几秒会被算进第一个采样的时间差，
    // 第一秒的帧率/码率会被摊薄，白白拉低整段成绩。
    await sampleOnce([]);
    await MU.sleep(200);

    const samples = [];
    const seconds = FORCED_SECONDS || phase.seconds;
    for (let i = 0; i < seconds; i++) {
      await sampleOnce(samples);
      setProgress(((index + (i + 1) / seconds) / PLAN.length) * 100);
      await MU.sleep(1000);
    }
    const summary = summarize(samples);
    const rec = {
      name: phase.name,
      label: phase.label,
      profile: phase.profile,
      abr: phase.abr,
      settle_s: phase.settle,
      seconds,
      summary,
      samples: samples.map((x) => ({
        pub_kbps: x.pub ? Math.round(x.pub.bitrate) : 0,
        sub_kbps: x.sub ? Math.round(x.sub.bitrate) : 0,
        pub_loss: x.pub ? +x.pub.lossPct.toFixed(2) : 0,
        sub_loss: x.sub ? +x.sub.lossPct.toFixed(2) : 0,
        rtt_ms: x.sub ? Math.round(x.sub.rttMs) : 0,
        jitter_ms: x.sub ? Math.round(x.sub.jitterMs) : 0,
        fps: x.sub ? Math.round(x.sub.fps) : 0,
        width: x.sub ? x.sub.width : 0,
        height: x.sub ? x.sub.height : 0,
        score: x.sub ? x.sub.score : 0,
        freeze: x.sub ? x.sub.freezes : 0,
        avail: x.pub ? Math.round(x.pub.availableOutgoingKbps || 0) : 0,
        abr_level: x.abr.level,
        abr_kbps: x.abr.kbps,
      })),
    };
    t.phases.push(rec);
    renderRow(phase, summary);
    log(
      '结果：上行 ' + summary.pubKbps + 'kbps / 下行 ' + summary.subKbps + 'kbps / 丢包 ' +
        summary.pubLossPct + '% / RTT ' + summary.rttMs + 'ms / 质量分 ' + summary.score +
        ' / 受限=' + summary.limit +
        (summary.abrEnabled ? ' / ABR L' + summary.abrLevel : ''),
      'good'
    );
  }

  async function finish(ok, error) {
    if (t.finished) return;
    t.finished = true;
    t.running = false;
    setProgress(100);
    setPhase(ok ? '完成' : '失败');
    if (ok) log('全部阶段完成', 'good');
    else log('测试失败：' + error, 'error');

    if (t.stopSynthetic) {
      try {
        t.stopSynthetic();
      } catch (e) {}
    }
    // 摄像头/麦克风也要停止，否则无头浏览器会一直持有采集设备不退出。
    if (t.media) {
      try {
        t.media.getTracks().forEach((tr) => tr.stop());
      } catch (e) {}
    }

    const report = {
      run_id: RUN_ID,
      test: 'weaknet-abr',
      started_at: t.startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      ok,
      error: error || null,
      netem: USE_NETEM,
      eip: EIP,
      app: APP,
      stream: STREAM,
      user_agent: navigator.userAgent,
      location: location.href,
      phases: t.phases,
      events: t.events,
      reconnects: t.reconnects,
    };
    t.report = report;

    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    $('#btnDownload').href = url;
    $('#btnDownload').download = 'weaknet-' + RUN_ID + '.json';
    $('#btnDownload').classList.remove('hidden');

    if (USE_NETEM) {
      try {
        const r = await postJson(MEET.netemUrl('/report'), report);
        log('报告已写入：' + r.file, 'good');
        setProfile(PROFILES.baseline);
      } catch (e) {
        log('报告写入网关失败（可手动下载 JSON）：' + e.message, 'error');
      }
    }
    // 主动释放 WHIP/WHEP 会话：让 SRS 立刻结束流，触发 DVR 收尾和转码子进程退出。
    try {
      if (t.sub) t.sub.close();
    } catch (e) {}
    try {
      if (t.pub) t.pub.close();
    } catch (e) {}

    $('#resultHint').textContent = ok ? '完成 · ' + t.phases.length + ' 个阶段' : '失败';
    document.title = 'DONE';
    window.__TEST_DONE__ = true;
    window.__TEST_REPORT__ = report;
    // 允许直接重跑：否则想换个档位再测一次只能刷新页面
    t.finished = false;
    const btn = $('#btnStart');
    if (btn) {
      btn.disabled = false;
      btn.textContent = ok ? '重新测试' : '重试';
    }
  }

  async function start() {
    if (t.running || t.finished) return;
    t.running = true;
    $('#btnStart').disabled = true;
    // 重跑时把上一轮的结果标记清掉，对比面板才会重新渲染
    window.__TEST_DONE__ = false;
    window.__TEST_REPORT__ = null;
    $('#resultTable tbody').innerHTML = '';
    t.phases = [];
    t.events = [];
    t.reconnects = 0;
    t.startedAt = new Date();
    setProgress(1);
    try {
      await connect();
      for (let i = 0; i < PLAN.length; i++) {
        await runPhase(PLAN[i], i);
      }
      await finish(true, null);
    } catch (e) {
      await finish(false, (e && (e.message || e.name)) || String(e));
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('#btnStart').addEventListener('click', start);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setPhase('浏览器不支持 getUserMedia');
      log('当前上下文无法使用摄像头/麦克风（需要 HTTPS 或 localhost）', 'error');
      return;
    }
    if (q.get('autorun') === '1') {
      setTimeout(start, 300);
    } else {
      setPhase('待开始');
    }
  });
})();
