/* 弱网治理：发送端自适应码率（ABR）+ 采集分辨率降级 + 音频优先 */
(function () {
  // 码率阶梯：每降一级同时降低采集分辨率与帧率，避免单纯压码率导致马赛克。
  // 分辨率下限固定为 320x180：再往下（160x90 甚至被编码器二次降到 80x44）在回放里
  // 放大就是整屏块状马赛克，用户看到的是"花屏"，其实只是分辨率太低，不是丢包损坏。
  const LADDER = [
    { kbps: 2500, w: 1280, h: 720, fps: 30 },
    { kbps: 2000, w: 1280, h: 720, fps: 30 },
    { kbps: 1500, w: 960, h: 540, fps: 30 },
    { kbps: 1000, w: 640, h: 360, fps: 30 },
    { kbps: 700, w: 640, h: 360, fps: 24 },
    { kbps: 500, w: 480, h: 270, fps: 20 },
    { kbps: 300, w: 320, h: 180, fps: 15 },
    { kbps: 150, w: 320, h: 180, fps: 8 },
  ];

  class AdaptiveController {
    constructor(opts) {
      this.sender = opts.sender || null;
      this.track = opts.track || null;
      this.onEvent = opts.onEvent || function () {};
      this.onUpdate = opts.onUpdate || function () {};
      this.enabled = false;
      this.level = 1;
      this.lastChange = 0;
      this.stable = 0;
      this.bad = 0;
      this.reason = '等待网络采样';
      this.audioFirst = false;
      this.lastSample = null;
      // ABR 关闭时实际下发的固定码率：面板要显示真实值，不能复用阶梯码率。
      this.fixedKbps = 0;
      // 采集源的真实分辨率，用于换算编码器的降采样比例。
      this.baseWidth = 1280;
      this.baseHeight = 720;
      if (this.track && this.track.getSettings) {
        const st = this.track.getSettings();
        if (st && st.width > 0 && st.height > 0) {
          this.baseWidth = st.width;
          this.baseHeight = st.height;
        }
      }
    }

    snapshot() {
      const lv = LADDER[this.level];
      return {
        enabled: this.enabled,
        level: this.level,
        maxLevel: LADDER.length - 1,
        // 关闭 ABR 时并不在阶梯上，码率/分辨率是 disable() 直接下发的固定值，
        // 否则面板会显示成阶梯里的 2000kbps，和真实下发的 1200kbps 对不上。
        kbps: this.enabled ? lv.kbps : (this.fixedKbps || lv.kbps),
        width: this.enabled ? lv.w : this.baseWidth,
        height: this.enabled ? lv.h : this.baseHeight,
        fps: this.enabled ? lv.fps : 30,
        reason: this.reason,
        audioFirst: this.audioFirst,
      };
    }

    emit() {
      this.onUpdate(this.snapshot());
    }

    apply() {
      const lv = LADDER[this.level];
      if (this.sender) {
        try {
          const p = this.sender.getParameters();
          if (p.encodings && p.encodings.length) {
            p.encodings[0].maxBitrate = lv.kbps * 1000;
            p.encodings[0].maxFramerate = lv.fps;
            // 由编码器做降采样，而不是依赖采集设备支持 applyConstraints，
            // 这样虚拟摄像头、采集卡等设备也能真实降分辨率。
            const scale = this.baseWidth / lv.w;
            p.encodings[0].scaleResolutionDownBy = scale > 1 ? Number(scale.toFixed(2)) : 1;
            // 保持分辨率：带宽不足时让编码器降帧率，而不是再偷偷降一次分辨率。
            // balanced 会让 WebRTC 在阶梯之外二次缩放（实测把 160x90 压到 80x44），
            // 录制回放放大后就是整屏马赛克。
            if ('degradationPreference' in p) p.degradationPreference = 'maintain-resolution';
            this.sender.setParameters(p).catch(() => {});
          }
        } catch (e) {}
      }
      if (this.track && this.track.applyConstraints) {
        // 只限制帧率；分辨率交给编码器的 scaleResolutionDownBy 统一处理，
        // 否则采集侧和编码侧会各降一次，实际输出比阶梯更小。
        this.track
          .applyConstraints({
            frameRate: { max: lv.fps, ideal: lv.fps },
          })
          .catch(() => {});
      }
      this.onEvent({
        type: 'abr',
        level: this.level,
        kbps: lv.kbps,
        width: lv.w,
        height: lv.h,
        fps: lv.fps,
        audioFirst: this.audioFirst,
        reason: this.reason,
      });
    }

    setLevel(n, reason) {
      n = Math.max(0, Math.min(LADDER.length - 1, n));
      if (n === this.level) return;
      this.level = n;
      this.reason = reason;
      this.lastChange = performance.now();
      this.audioFirst = n >= 6;
      this.apply();
      this.emit();
    }

    enable() {
      this.enabled = true;
      this.fixedKbps = 0;
      this.level = 1;
      this.reason = 'ABR 已开启';
      this.stable = 0;
      this.bad = 0;
      this.audioFirst = false;
      this.apply();
      this.emit();
    }

    disable(fixedKbps) {
      this.enabled = false;
      this.reason = '固定码率';
      this.audioFirst = false;
      // 对照组使用满分辨率档，避免报告里残留上一阶段的自适应档位。
      this.level = 1;
      const kbps = fixedKbps || 2500;
      this.fixedKbps = kbps;
      if (this.sender) {
        try {
          const p = this.sender.getParameters();
          if (p.encodings && p.encodings.length) {
            p.encodings[0].maxBitrate = kbps * 1000;
            p.encodings[0].maxFramerate = 30;
            // 回到原始分辨率，保证对照组使用满分辨率编码。
            p.encodings[0].scaleResolutionDownBy = 1;
            this.sender.setParameters(p).catch(() => {});
          }
        } catch (e) {}
      }
      if (this.track && this.track.applyConstraints) {
        this.track.applyConstraints({ frameRate: { max: 30 } }).catch(() => {});
      }
      this.onEvent({ type: 'abr-off', kbps: kbps });
      this.emit();
    }

    update(sample) {
      if (!this.enabled || !sample) return;
      this.lastSample = sample;
      const now = performance.now();
      const loss = sample.lossEma || 0;
      const rtt = sample.rttEma || 0;
      const limit = sample.qualityLimitationReason || 'none';

      // 极差网络：连续两次严重拥塞，直接进入音频优先档，先保住声音。
      if (loss >= 22 || rtt >= 700 || (limit === 'bandwidth' && loss >= 12)) {
        this.bad++;
      } else {
        this.bad = 0;
      }
      if (this.bad >= 2) {
        this.bad = 0;
        this.setLevel(7, '严重拥塞，音频优先');
        return;
      }

      // 降档：有 1.5s 冷却，避免一抖动就连续跳档。
      if (now - this.lastChange < 1500) {
        if (loss < 1.5 && rtt < 180) this.stable++;
        return;
      }
      if (loss >= 10 || rtt >= 400) {
        this.stable = 0;
        this.setLevel(this.level + 2, '丢包 ' + loss.toFixed(1) + '% / RTT ' + Math.round(rtt) + 'ms');
        return;
      }
      if (loss >= 4 || rtt >= 260) {
        this.stable = 0;
        this.setLevel(this.level + 1, '网络拥塞，主动降档');
        return;
      }
      if (limit === 'bandwidth' && loss >= 2) {
        this.stable = 0;
        this.setLevel(this.level + 1, '编码器受限（bandwidth）');
        return;
      }

      // 升档：连续稳定 + 可用带宽估计支持下一档才升，避免窄链路里“降档→恢复→再撞墙”反复抖动。
      // 已经掉到音频优先档时放宽到连续 4 个采样，尽快离开“有声音没画面”的状态。
      if (loss < 1.5 && rtt < 180) {
        this.stable++;
        const nextKbps = LADDER[Math.max(0, this.level - 1)].kbps;
        const avail = sample.availableOutgoingKbps || 0;
        const fits = !avail || avail > nextKbps * 1.15;
        // 音频优先档（L7）只是应急落脚点：网络一稳就尽快回到上一档，别停在“有声音没画面”。
        const need = this.level >= 7 ? 2 : this.level >= 6 ? 4 : 12;
        if (this.stable >= need && this.level > 0 && fits) {
          this.stable = 0;
          this.setLevel(this.level - 1, '网络恢复，试探升档');
        }
      } else {
        this.stable = 0;
      }
    }
  }

  window.Governance = { AdaptiveController, LADDER };
})();
