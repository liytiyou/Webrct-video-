/* WebRTC 指标采集：把 getStats 原始报告整理成 RTT / 丢包 / 抖动 / 码率 / 帧率 / 质量分 */
(function () {
  const V = (r, k, d) => (r && typeof r[k] === 'number' && isFinite(r[k]) ? r[k] : d);

  function gradeOf(score) {
    if (score >= 85) return { text: '优秀', cls: 'good' };
    if (score >= 70) return { text: '良好', cls: 'ok' };
    if (score >= 50) return { text: '一般', cls: 'warn' };
    return { text: '较差', cls: 'bad' };
  }

  function scoreOf(s) {
    let score = 100;
    const loss = s.lossEma || 0;
    const rtt = s.rttEma || 0;
    const jitter = s.jitterMs || 0;
    score -= Math.min(40, Math.max(0, loss - 1) * 4);
    score -= Math.min(25, Math.max(0, rtt - 100) / 16);
    score -= Math.min(15, Math.max(0, jitter - 20) / 4);
    // 帧率代表“画面在不在动”：丢包低但只有 2fps，用户看到的就是冻屏，所以帧率不足按主权重扣分。
    // 但几乎没有视频流量时（自己/对方关了摄像头，浏览器只零星发几帧黑屏），不该算成网络差。
    const fps = s.fps || 0;
    const noVideo = fps < 3 && (s.videoKbps || 0) < 20;
    if (noVideo) score -= 5;
    else if (fps > 0) score -= Math.min(45, Math.max(0, 20 - fps) * 2.2);
    else score -= 45;
    if (s.freezes > 0) score -= Math.min(20, s.freezes * 6);
    if (s.qualityLimitationReason === 'bandwidth') score -= 5;
    return Math.max(0, Math.round(score));
  }

  class StatsSampler {
    constructor(pc, role, label) {
      this.pc = pc;
      this.role = role; // 'pub' | 'sub'
      this.label = label || '';
      this.prev = null;
      this.prevRows = new Map();
      this.history = [];
      this.last = null;
      this.lossEma = 0;
      this.rttEma = 0;
    }

    pick(rows, type, kind) {
      for (const r of rows.values()) {
        if (r.type === type && (!kind || r.kind === kind || r.mediaType === kind)) return r;
      }
      return null;
    }

    async sample(nowMs) {
      const now = nowMs || Date.now();
      let report;
      try {
        report = await this.pc.getStats();
      } catch (e) {
        return null;
      }
      const rows = new Map();
      report.forEach((r) => rows.set(r.id, r));

      const outVideo = this.pick(rows, 'outbound-rtp', 'video');
      const outAudio = this.pick(rows, 'outbound-rtp', 'audio');
      const inVideo = this.pick(rows, 'inbound-rtp', 'video');
      const inAudio = this.pick(rows, 'inbound-rtp', 'audio');
      const remVideo = this.pick(rows, 'remote-inbound-rtp', 'video') || this.pick(rows, 'remote-inbound-rtp', 'audio');
      let pair = null;
      for (const r of rows.values()) {
        if (r.type !== 'candidate-pair' || r.state !== 'succeeded') continue;
        if (r.selected || r.nominated) {
          pair = r;
          break;
        }
        if (!pair && V(r, 'currentRoundTripTime', -1) >= 0) pair = r;
      }

      const video = this.role === 'pub' ? outVideo : inVideo;
      const bytes =
        this.role === 'pub'
          ? V(outVideo, 'bytesSent', 0) + V(outAudio, 'bytesSent', 0)
          : V(inVideo, 'bytesReceived', 0) + V(inAudio, 'bytesReceived', 0);
      const frames =
        this.role === 'pub' ? V(outVideo, 'framesEncoded', 0) : V(inVideo, 'framesDecoded', 0);
      // 只统计视频字节：音频正常但视频为 0，说明本机浏览器根本没有编码/发送视频
      const videoBytes =
        this.role === 'pub' ? V(outVideo, 'bytesSent', 0) : V(inVideo, 'bytesReceived', 0);

      let dt = 0;
      let bitrate = 0;
      let videoKbps = 0;
      let fps = 0;
      if (this.prev) {
        dt = Math.max(0.2, (now - this.prev.t) / 1000);
        bitrate = (Math.max(0, bytes - this.prev.bytes) * 8) / 1000 / dt;
        videoKbps = (Math.max(0, videoBytes - (this.prev.videoBytes || 0)) * 8) / 1000 / dt;
        fps = Math.max(0, frames - this.prev.frames) / dt;
      }

      // 接收端丢包：用累计包数差计算瞬时丢包率；发送端优先用 RTCP RR 的 fractionLost。
      let loss = 0;
      let lossRaw = null;
      if (this.role === 'pub') {
        if (remVideo && isFinite(remVideo.fractionLost)) {
          loss = remVideo.fractionLost * 100;
          lossRaw = loss;
        }
      } else {
        const lost = V(inVideo, 'packetsLost', 0) + V(inAudio, 'packetsLost', 0);
        const recv = V(inVideo, 'packetsReceived', 0) + V(inAudio, 'packetsReceived', 0);
        if (this.prev) {
          const dLost = Math.max(0, lost - this.prev.lost);
          const dRecv = Math.max(0, recv - this.prev.recv);
          if (dLost + dRecv > 0) loss = (dLost / (dLost + dRecv)) * 100;
          lossRaw = dLost;
        } else if (lost + recv > 0) {
          loss = (lost / (lost + recv)) * 100;
        }
      }

      let rtt = 0;
      if (remVideo && isFinite(remVideo.roundTripTime)) rtt = remVideo.roundTripTime * 1000;
      else if (pair && isFinite(pair.currentRoundTripTime)) rtt = pair.currentRoundTripTime * 1000;
      else if (pair && isFinite(pair.roundTripTime)) rtt = pair.roundTripTime * 1000;

      let jitter = 0;
      if (this.role === 'pub' && remVideo && isFinite(remVideo.jitter)) jitter = remVideo.jitter * 1000;
      else if (inVideo && isFinite(inVideo.jitter)) jitter = inVideo.jitter * 1000;
      else if (inAudio && isFinite(inAudio.jitter)) jitter = inAudio.jitter * 1000;

      let jitterBufferMs = 0;
      if (inVideo && V(inVideo, 'jitterBufferEmittedCount', 0) > 0) {
        jitterBufferMs = (V(inVideo, 'jitterBufferDelay', 0) / inVideo.jitterBufferEmittedCount) * 1000;
      }

      let freezes = 0;
      if (this.role === 'sub' && inVideo && this.prevRows.has(inVideo.id)) {
        freezes = Math.max(0, V(inVideo, 'freezeCount', 0) - V(this.prevRows.get(inVideo.id), 'freezeCount', 0));
      }

      const codecRow = video && video.codecId ? rows.get(video.codecId) : null;
      const codec = codecRow ? String(codecRow.mimeType || '').split(' ')[0].replace('video/', '') : '';

      this.lossEma = this.prev ? this.lossEma * 0.65 + loss * 0.35 : loss;
      this.rttEma = this.prev ? this.rttEma * 0.6 + rtt * 0.4 : rtt;

      const s = {
        t: now,
        role: this.role,
        bitrate,
        videoKbps,
        lossPct: loss,
        lossEma: this.lossEma,
        lostPackets: lossRaw,
        rttMs: rtt,
        rttEma: this.rttEma,
        jitterMs: jitter,
        jitterBufferMs,
        fps,
        width: V(video, 'frameWidth', 0),
        height: V(video, 'frameHeight', 0),
        codec,
        qualityLimitationReason: (outVideo && outVideo.qualityLimitationReason) || 'none',
        availableOutgoingKbps: V(pair, 'availableOutgoingBitrate', 0) / 1000,
        freezes,
        nack: V(outVideo, 'nackCount', 0) + V(inVideo, 'nackCount', 0),
        pli: V(outVideo, 'pliCount', 0) + V(inVideo, 'pliCount', 0),
        bytes,
        videoBytes,
        packets: V(video, this.role === 'pub' ? 'packetsSent' : 'packetsReceived', 0),
      };
      s.score = scoreOf(s);
      s.grade = gradeOf(s.score);

      this.prev = { t: now, bytes, videoBytes, frames, lost: V(inVideo, 'packetsLost', 0) + V(inAudio, 'packetsLost', 0), recv: V(inVideo, 'packetsReceived', 0) + V(inAudio, 'packetsReceived', 0) };
      this.prevRows = rows;
      this.history.push(s);
      if (this.history.length > 120) this.history.shift();
      this.last = s;
      return s;
    }
  }

  function withAlpha(color, a) {
    if (typeof color === 'string' && color[0] === '#') {
      let hex = color.slice(1);
      if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
      const n = parseInt(hex, 16);
      return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')';
    }
    return color;
  }

  class Sparkline {
    constructor(canvas, opts) {
      this.canvas = canvas;
      this.opts = opts || {};
      this.values = [];
    }

    push(v) {
      if (v === null || v === undefined || !isFinite(v)) return;
      this.values.push(v);
      if (this.values.length > 90) this.values.shift();
      this.draw();
    }

    set(values) {
      this.values = (values || []).filter((v) => isFinite(v));
      if (this.values.length > 90) this.values = this.values.slice(-90);
      this.draw();
    }

    draw() {
      const c = this.canvas;
      if (!c) return;
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(40, c.clientWidth);
      const h = Math.max(20, c.clientHeight);
      if (c.width !== Math.floor(w * dpr) || c.height !== Math.floor(h * dpr)) {
        c.width = Math.floor(w * dpr);
        c.height = Math.floor(h * dpr);
      }
      const ctx = c.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const pad = 3;
      ctx.strokeStyle = 'rgba(148,163,184,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h - pad);
      ctx.lineTo(w, h - pad);
      ctx.stroke();

      const vals = this.values;
      if (!vals.length) {
        ctx.fillStyle = 'rgba(140,151,169,0.9)';
        ctx.font = '10px system-ui, sans-serif';
        ctx.fillText('等待数据', 6, h / 2 + 3);
        return;
      }
      let max = this.opts.max || Math.max.apply(null, vals);
      let min = this.opts.min !== undefined ? this.opts.min : 0;
      if (!isFinite(max) || max <= min) max = min + 1;
      const scaleX = (i) => (vals.length === 1 ? w - pad : pad + (i * (w - pad * 2)) / (vals.length - 1));
      const scaleY = (v) => h - pad - ((v - min) / (max - min)) * (h - pad * 2);

      const color = this.opts.color || '#22d3ee';
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, withAlpha(color, 0.28));
      grad.addColorStop(1, withAlpha(color, 0.02));
      ctx.beginPath();
      vals.forEach((v, i) => {
        const x = scaleX(i);
        const y = scaleY(v);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.lineTo(scaleX(vals.length - 1), h - pad);
      ctx.lineTo(scaleX(0), h - pad);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      const lastX = scaleX(vals.length - 1);
      const lastY = scaleY(vals[vals.length - 1]);
      ctx.beginPath();
      ctx.arc(lastX, lastY, 2, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }
  }

  window.Metrics = { StatsSampler, Sparkline, scoreOf, gradeOf };
})();
