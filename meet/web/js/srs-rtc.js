/* WHIP / WHEP 信令封装：SRS 的 HTTP 信令，无第三方 SDK 依赖 */
(function () {
  class SrsRtcError extends Error {
    constructor(message, status, body) {
      super(message);
      this.name = 'SrsRtcError';
      this.status = status || 0;
      this.body = body || '';
    }
  }

  function debug(msg) {
    try {
      if (window.__MEET_TRACE__) window.__MEET_TRACE__(msg);
    } catch (e) {}
  }

  function candidatesOf(sdp) {
    return (sdp.match(/a=candidate:[^\r\n]+/g) || []).join(' | ');
  }

  function waitIceGathering(pc, timeoutMs) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        pc.removeEventListener('icegatheringstatechange', onChange);
        clearTimeout(timer);
        resolve();
      };
      const onChange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      pc.addEventListener('icegatheringstatechange', onChange);
      // 非 trickle：最多等 1.2s，把 host candidate 带进 SDP
      const timer = setTimeout(finish, timeoutMs || 1200);
    });
  }

  function wireState(pc, onState) {
    if (!onState) return;
    const emit = () => {
      onState({
        connectionState: pc.connectionState,
        iceConnectionState: pc.iceConnectionState,
        iceGatheringState: pc.iceGatheringState,
      });
    };
    pc.addEventListener('connectionstatechange', emit);
    pc.addEventListener('iceconnectionstatechange', emit);
    emit();
  }

  async function postSdp(url, offerSdp) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/sdp' },
        body: offerSdp,
        cache: 'no-store',
      });
    } catch (e) {
      throw new SrsRtcError('无法连接信令服务：' + e.message, 0, '');
    }
    const text = await res.text();
    if (!res.ok) {
      throw new SrsRtcError('信令失败 HTTP ' + res.status, res.status, text.slice(0, 400));
    }
    if (!text || text.indexOf('v=') !== 0) {
      // 被房主移出的成员再次推流/拉流时，SRS 返回 5044 RtcMemberKicked
      if (text && (text.indexOf('RtcMemberKicked') >= 0 || text.indexOf('5044') >= 0)) {
        throw new SrsRtcError('你已被移出该会议', 403, text.slice(0, 400));
      }
      throw new SrsRtcError('信令返回了非法 SDP', res.status, text.slice(0, 400));
    }
    const loc = res.headers.get('Location');
    return { answer: text, location: loc ? new URL(loc, url).href : null };
  }

  function buildUrl(kind, opts) {
    const app = encodeURIComponent(opts.app);
    const stream = encodeURIComponent(opts.stream);
    let url = (opts.baseUrl || '') + '/rtc/v1/' + kind + '/?app=' + app + '&stream=' + stream;
    // 房间成员标识：SRS 用它把同一个人的推流与所有拉流会话归到一组，便于房主“移出”。
    if (opts.member) url += '&member=' + encodeURIComponent(opts.member);
    if (opts.eip) url += '&eip=' + encodeURIComponent(opts.eip);
    if (opts.codec) url += '&codec=' + encodeURIComponent(opts.codec);
    return url;
  }

  // SRS 的 eip 只能改 IP，不能改端口；把 answer 里的 UDP candidate 端口改写到弱网网关。
  function rewriteCandidatePort(sdp, port) {
    if (!port) return sdp;
    return sdp
      .split('\r\n')
      .map((line) => {
        if (line.indexOf('a=candidate:') !== 0) return line;
        const parts = line.split(' ');
        if (parts.length >= 6 && parts[2].toLowerCase() === 'udp') parts[5] = String(port);
        return parts.join(' ');
      })
      .join('\r\n');
  }

  function closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    try {
      session.pc.close();
    } catch (e) {}
    if (session.location) {
      // SRS 通过 Location 里的 token 删除会话；用 keepalive 保证离开页面也能清理。
      fetch(session.location, { method: 'DELETE', keepalive: true, mode: 'cors' }).catch(() => {});
    }
  }

  /**
   * 推流：浏览器 -> SRS（WHIP）
   * @returns {{pc, location, stream, close}}
   */
  async function publish(opts) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const mediaStream = opts.mediaStream;
    const audio = mediaStream.getAudioTracks()[0];
    const video = mediaStream.getVideoTracks()[0];

    let videoSender = null;
    if (audio) pc.addTrack(audio, mediaStream);
    if (video) {
      videoSender = pc.addTrack(video, mediaStream);
      if (opts.maxBitrate && videoSender.getParameters) {
        try {
          const p = videoSender.getParameters();
          if (p.encodings && p.encodings.length) {
            p.encodings[0].maxBitrate = opts.maxBitrate;
            await videoSender.setParameters(p);
          }
        } catch (e) {
          // Firefox 某些版本不允许在协商前设置，ABR 控制器会在采样后重试
        }
      }
    }

    wireState(pc, opts.onState);
    pc.addEventListener('icecandidateerror', (e) => {
      debug('icecandidateerror ' + (e.address || '') + ':' + (e.port || '') + ' code=' + e.errorCode + ' ' + (e.errorText || ''));
      opts.onIceError && opts.onIceError(e);
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc, 1200);
    debug('publish offer candidates: ' + candidatesOf(pc.localDescription.sdp));

    const url = buildUrl('whip', opts);
    const { answer, location } = await postSdp(url, pc.localDescription.sdp);
    const finalSdp = rewriteCandidatePort(answer, opts.candidatePort);
    debug('publish answer candidates: ' + candidatesOf(finalSdp));
    await pc.setRemoteDescription({ type: 'answer', sdp: finalSdp });

    const session = {
      kind: 'publish',
      pc,
      location,
      app: opts.app,
      stream: opts.stream,
      videoSender,
      closed: false,
      close: () => closeSession(session),
    };
    return session;
  }

  /**
   * 拉流：浏览器 <- SRS（WHEP）
   * @returns {{pc, location, stream, close}}
   */
  async function play(opts) {
    const pc = new RTCPeerConnection({ iceServers: [] });
    const remoteStream = new MediaStream();
    const tracks = [];

    // 同时请求音视频；如果对端只有音频/视频，SRS 会只回可用轨道。
    pc.addTransceiver('audio', { direction: 'recvonly' });
    pc.addTransceiver('video', { direction: 'recvonly' });

    pc.addEventListener('track', (ev) => {
      if (ev.track) {
        tracks.push(ev.track);
        remoteStream.addTrack(ev.track);
        opts.onTrack && opts.onTrack(remoteStream, ev.track);
      }
    });
    wireState(pc, opts.onState);
    pc.addEventListener('icecandidateerror', (e) => {
      debug('icecandidateerror ' + (e.address || '') + ':' + (e.port || '') + ' code=' + e.errorCode + ' ' + (e.errorText || ''));
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc, 1200);
    debug('play offer candidates: ' + candidatesOf(pc.localDescription.sdp));

    const url = buildUrl('whep', opts);
    const { answer, location } = await postSdp(url, pc.localDescription.sdp);
    const finalSdp = rewriteCandidatePort(answer, opts.candidatePort);
    debug('play answer candidates: ' + candidatesOf(finalSdp));
    await pc.setRemoteDescription({ type: 'answer', sdp: finalSdp });

    const session = {
      kind: 'play',
      pc,
      location,
      app: opts.app,
      stream: opts.stream,
      remoteStream,
      tracks,
      closed: false,
      close: () => closeSession(session),
    };
    return session;
  }

  window.SrsRtc = { publish, play, SrsRtcError };
})();
