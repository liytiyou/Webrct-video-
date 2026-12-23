#include "transcoder/tc_pipeline.h"

#include <algorithm>
#include <cstring>
#include <mutex>
#include <vector>

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/audio_fifo.h>
#include <libavutil/avutil.h>
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#include <libswresample/swresample.h>
#include <libswscale/swscale.h>
}

#include "common/media_log.h"
#include "common/media_time.h"

namespace transcoder {

using media::now_ms;

namespace {

std::string ff_err(int ret) {
    char buf[AV_ERROR_MAX_STRING_SIZE] = {0};
    av_strerror(ret, buf, sizeof(buf));
    return std::string(buf);
}

// 源流丢包会让一帧的 NALU 不完整：解码器会做错误隐藏并把结果标记为损坏。
// 这种帧一旦继续编码，花屏就被“烤”进码流，并且沿参考帧一直传播到下一个 IDR。
bool frame_is_corrupt(const AVFrame* f) {
    if (f->flags & AV_FRAME_FLAG_CORRUPT) {
        return true;
    }
    const int mask = FF_DECODE_ERROR_INVALID_BITSTREAM | FF_DECODE_ERROR_MISSING_REFERENCE |
                     FF_DECODE_ERROR_CONCEALMENT_ACTIVE;
    return (f->decode_error_flags & mask) != 0;
}

struct EngineStat {
    std::string name;
    int width = 0;
    int height = 0;
    std::atomic<uint64_t> video_frames{0};
    std::atomic<uint64_t> video_dropped{0};
    std::atomic<uint64_t> audio_frames{0};
    std::atomic<uint64_t> video_bytes{0};
    std::atomic<uint64_t> audio_bytes{0};
    std::atomic<uint64_t> keyframes{0};
    // 源流丢包后主动刷新的 IDR 次数（见 Impl::run 的坏帧处理）。
    std::atomic<uint64_t> forced_idr{0};

    nlohmann::json to_json(double uptime_s) const {
        nlohmann::json j;
        j["name"] = name;
        j["width"] = width;
        j["height"] = height;
        j["video_frames"] = video_frames.load();
        j["video_dropped"] = video_dropped.load();
        j["forced_idr"] = forced_idr.load();
        j["audio_frames"] = audio_frames.load();
        j["video_bytes"] = video_bytes.load();
        j["audio_bytes"] = audio_bytes.load();
        j["keyframes"] = keyframes.load();
        double kbps = 0.0;
        if (uptime_s > 0.5) {
            kbps = static_cast<double>(video_bytes.load() + audio_bytes.load()) * 8.0 / 1000.0 /
                   uptime_s;
        }
        j["avg_kbps"] = static_cast<int64_t>(kbps + 0.5);
        return j;
    }
};

struct Renderer {
    EngineConfig cfg;
    AVFormatContext* out = nullptr;
    AVCodecContext* venc = nullptr;
    AVCodecContext* aenc = nullptr;
    AVStream* vst = nullptr;
    AVStream* ast = nullptr;
    SwsContext* sws = nullptr;
    SwrContext* swr = nullptr;
    AVFrame* scaled = nullptr;
    AVFrame* resampled = nullptr;
    // 多个档位共用同一帧解码结果，改 PTS 前必须做引用拷贝，否则会污染其它档位。
    AVFrame* in_ref = nullptr;
    // AAC 一帧固定 1024 样本，重采样出来的样本数不固定，必须用 FIFO 重新分帧。
    AVAudioFifo* afifo = nullptr;
    AVFrame* aframe = nullptr;
    int aenc_frame_size = 1024;

    int sws_src_w = 0;
    int sws_src_h = 0;
    int sws_src_fmt = AV_PIX_FMT_NONE;
    int swr_in_rate = 0;
    int swr_in_channels = 0;
    AVSampleFormat swr_in_fmt = AV_SAMPLE_FMT_NONE;

    int64_t last_video_pts = -1;
    int64_t last_video_us = -1;
    // 源流出现坏帧后，下一帧要立刻编成 IDR，避免花屏延续整个 GOP。
    bool need_idr = false;
    int64_t audio_samples = 0;
    std::unique_ptr<EngineStat> stat;
};

}  // namespace

struct TranscodeJob::Impl {
    ServiceConfig cfg;
    std::string stream;

    AVFormatContext* in = nullptr;
    AVCodecContext* vdec = nullptr;
    AVCodecContext* adec = nullptr;
    int vstream = -1;
    int astream = -1;
    AVPacket* pkt = nullptr;
    AVFrame* frame = nullptr;

    std::vector<std::unique_ptr<Renderer>> rends;

    std::atomic<bool> running{false};
    std::atomic<bool> stop{false};
    std::atomic<int64_t> last_frame_ms{0};
    std::atomic<uint64_t> frames_in{0};
    std::atomic<uint64_t> frames_decoded{0};
    std::atomic<uint64_t> errors{0};
    // 源流里检测到并丢弃的坏帧数（RTC 丢包导致 NALU 不完整的典型表现）。
    std::atomic<uint64_t> corrupt_frames{0};
    int64_t started_ms = 0;

    mutable std::mutex err_mu;
    std::string err;

    void set_error(const std::string& msg) {
        std::lock_guard<std::mutex> lock(err_mu);
        if (err.empty()) {
            err = msg;
        }
    }

    std::string get_error() const {
        std::lock_guard<std::mutex> lock(err_mu);
        return err;
    }

    bool open(std::string* out_err);
    void run();
    void close();
    bool open_decoder(int stream_index, AVCodecContext** ctx, std::string* out_err);
    bool open_renderer(Renderer* r, const EngineConfig& e, std::string* out_err);
    void handle_video_frame(AVFrame* f);
    void handle_audio_frame(AVFrame* f);
    bool encode_video(Renderer* r, AVFrame* f);
    bool encode_audio(Renderer* r, AVFrame* f);
    bool send_audio_frames(Renderer* r);
    bool drain_encoder(Renderer* r, AVCodecContext* enc, AVStream* st, bool video);
    bool write_packet(Renderer* r, AVPacket* p, bool video);
    bool flush_renderer(Renderer* r);
    nlohmann::json stats_json() const;
};

bool TranscodeJob::Impl::open_decoder(int stream_index, AVCodecContext** ctx, std::string* out_err) {
    AVStream* st = in->streams[stream_index];
    const AVCodec* codec = avcodec_find_decoder(st->codecpar->codec_id);
    if (!codec) {
        if (out_err) *out_err = "找不到解码器: " + std::string(avcodec_get_name(st->codecpar->codec_id));
        return false;
    }
    *ctx = avcodec_alloc_context3(codec);
    if (!*ctx) {
        if (out_err) *out_err = "avcodec_alloc_context3 失败";
        return false;
    }
    int ret = avcodec_parameters_to_context(*ctx, st->codecpar);
    if (ret < 0) {
        if (out_err) *out_err = "参数复制失败: " + ff_err(ret);
        return false;
    }
    (*ctx)->pkt_timebase = st->time_base;
    (*ctx)->time_base = st->time_base;
    // 源流丢包时也让解码器输出帧并打上损坏标记，上层才能把坏帧丢掉而不是编进去。
    (*ctx)->flags |= AV_CODEC_FLAG_OUTPUT_CORRUPT;
    ret = avcodec_open2(*ctx, codec, nullptr);
    if (ret < 0) {
        if (out_err) *out_err = "解码器打开失败: " + ff_err(ret);
        return false;
    }
    return true;
}

bool TranscodeJob::Impl::open_renderer(Renderer* r, const EngineConfig& e, std::string* out_err) {
    r->cfg = e;
    r->stat.reset(new EngineStat());
    r->stat->name = e.name;
    r->stat->width = e.width;
    r->stat->height = e.height;

    const std::string url = output_url(cfg, stream, e.name);
    int ret = avformat_alloc_output_context2(&r->out, nullptr, "flv", url.c_str());
    if (ret < 0 || !r->out) {
        if (out_err) *out_err = "创建输出上下文失败: " + ff_err(ret);
        return false;
    }

    // 视频：libx264 软件编码，参数与 SRS transcode engine 对齐。
    const AVCodec* vc = avcodec_find_encoder_by_name("libx264");
    if (!vc) {
        vc = avcodec_find_encoder(AV_CODEC_ID_H264);
    }
    if (!vc) {
        if (out_err) *out_err = "找不到 H.264 编码器（libx264）";
        return false;
    }
    r->venc = avcodec_alloc_context3(vc);
    r->venc->width = e.width;
    r->venc->height = e.height;
    r->venc->pix_fmt = AV_PIX_FMT_YUV420P;
    r->venc->time_base = AVRational{1, e.fps};
    r->venc->framerate = AVRational{e.fps, 1};
    r->venc->bit_rate = static_cast<int64_t>(e.vbitrate_kbps) * 1000;
    r->venc->rc_min_rate = r->venc->bit_rate;
    r->venc->rc_max_rate = r->venc->bit_rate;
    r->venc->rc_buffer_size = e.vbitrate_kbps * 1000;
    r->venc->gop_size = e.fps * e.gop_sec;
    r->venc->max_b_frames = 0;
    r->venc->thread_count = e.vthreads;
    r->venc->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    if (r->venc->priv_data) {
        av_opt_set(r->venc->priv_data, "preset", e.vpreset.c_str(), 0);
        av_opt_set(r->venc->priv_data, "tune", e.tune.c_str(), 0);
        av_opt_set(r->venc->priv_data, "profile", e.vprofile.c_str(), 0);
        // 不打开这个选项时，libx264 会把“请求关键帧”降级成非 IDR 的 I 帧，
        // 无法让播放端从丢包花屏中恢复。
        if (av_opt_set(r->venc->priv_data, "forced-idr", "1", 0) < 0) {
            MLOG_WARN("[%s/%s] libx264 不支持 forced-idr，坏帧后只能等下一个 GOP 恢复", stream.c_str(),
                      e.name.c_str());
        }
    }
    ret = avcodec_open2(r->venc, vc, nullptr);
    if (ret < 0) {
        if (out_err) *out_err = "[" + e.name + "] x264 打开失败: " + ff_err(ret);
        return false;
    }

    r->vst = avformat_new_stream(r->out, nullptr);
    if (!r->vst) {
        if (out_err) *out_err = "创建输出视频流失败";
        return false;
    }
    avcodec_parameters_from_context(r->vst->codecpar, r->venc);
    r->vst->time_base = r->venc->time_base;

    // 音频：AAC 编码，采样率/声道/码率按档位配置。
    const AVCodec* ac = avcodec_find_encoder(AV_CODEC_ID_AAC);
    if (!ac) {
        if (out_err) *out_err = "找不到 AAC 编码器";
        return false;
    }
    r->aenc = avcodec_alloc_context3(ac);
    r->aenc->sample_rate = e.asample_rate;
    r->aenc->bit_rate = static_cast<int64_t>(e.abitrate_kbps) * 1000;
    av_channel_layout_default(&r->aenc->ch_layout, e.achannels);
    r->aenc->sample_fmt =
        (ac->sample_fmts && ac->sample_fmts[0] != AV_SAMPLE_FMT_NONE) ? ac->sample_fmts[0]
                                                                      : AV_SAMPLE_FMT_FLTP;
    r->aenc->time_base = AVRational{1, e.asample_rate};
    r->aenc->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    ret = avcodec_open2(r->aenc, ac, nullptr);
    if (ret < 0) {
        if (out_err) *out_err = "[" + e.name + "] AAC 打开失败: " + ff_err(ret);
        return false;
    }
    r->aenc_frame_size = r->aenc->frame_size > 0 ? r->aenc->frame_size : 1024;
    // AAC 编码器有 initial_padding（1024 样本）的编码延迟，输出包 PTS = 输入 PTS - padding；
    // 这里从 padding 起算，保证首包时间戳为 0，FLV/RTMP 不接受负 DTS。
    r->audio_samples = r->aenc->initial_padding;
    r->afifo = av_audio_fifo_alloc(r->aenc->sample_fmt, r->aenc->ch_layout.nb_channels,
                                   r->aenc_frame_size * 4);
    if (!r->afifo) {
        if (out_err) *out_err = "[" + e.name + "] 音频 FIFO 分配失败";
        return false;
    }

    r->ast = avformat_new_stream(r->out, nullptr);
    if (!r->ast) {
        if (out_err) *out_err = "创建输出音频流失败";
        return false;
    }
    avcodec_parameters_from_context(r->ast->codecpar, r->aenc);
    r->ast->time_base = r->aenc->time_base;

    AVDictionary* opts = nullptr;
    av_dict_set(&opts, "rw_timeout", "5000000", 0);
    ret = avio_open2(&r->out->pb, url.c_str(), AVIO_FLAG_WRITE, nullptr, &opts);
    av_dict_free(&opts);
    if (ret < 0) {
        if (out_err) *out_err = "[" + e.name + "] 连接推流地址失败 " + url + ": " + ff_err(ret);
        return false;
    }
    // AAC 编码器有 1024 样本的起始延迟，首包 DTS 会是负数；让 FLV 复用器整体平移到 0。
    r->out->avoid_negative_ts = AVFMT_AVOID_NEG_TS_MAKE_ZERO;
    // 实时转码不能按默认的 10s 窗口做严格交织，200ms 足够抹平音视频到达抖动。
    r->out->max_interleave_delta = 200000;
    ret = avformat_write_header(r->out, nullptr);
    if (ret < 0) {
        if (out_err) *out_err = "[" + e.name + "] 写 RTMP 头失败: " + ff_err(ret);
        return false;
    }
    MLOG_INFO("[%s] 输出 %s (%dx%d %dkbps %dfps)", stream.c_str(), url.c_str(), e.width,
              e.height, e.vbitrate_kbps, e.fps);
    return true;
}

bool TranscodeJob::Impl::open(std::string* out_err) {
    const std::string url = input_url(cfg, stream);
    avformat_network_init();

    AVDictionary* opts = nullptr;
    av_dict_set(&opts, "rw_timeout", "5000000", 0);
    int ret = avformat_open_input(&in, url.c_str(), nullptr, &opts);
    av_dict_free(&opts);
    if (ret < 0) {
        if (out_err) *out_err = "打开输入失败 " + url + ": " + ff_err(ret);
        return false;
    }
    ret = avformat_find_stream_info(in, nullptr);
    if (ret < 0) {
        if (out_err) *out_err = "读取流信息失败: " + ff_err(ret);
        return false;
    }

    vstream = av_find_best_stream(in, AVMEDIA_TYPE_VIDEO, -1, -1, nullptr, 0);
    astream = av_find_best_stream(in, AVMEDIA_TYPE_AUDIO, -1, -1, nullptr, 0);
    if (vstream < 0) {
        if (out_err) *out_err = "输入没有视频流: " + url;
        return false;
    }
    if (!open_decoder(vstream, &vdec, out_err)) {
        return false;
    }
    if (astream >= 0 && !open_decoder(astream, &adec, out_err)) {
        return false;
    }

    for (const auto& e : cfg.engines) {
        std::unique_ptr<Renderer> r(new Renderer());
        if (!open_renderer(r.get(), e, out_err)) {
            return false;
        }
        rends.push_back(std::move(r));
    }

    MLOG_INFO("[%s] 输入 %s 视频=%s 音频=%s 档位=%zu", stream.c_str(), url.c_str(),
              avcodec_get_name(in->streams[vstream]->codecpar->codec_id),
              astream >= 0 ? avcodec_get_name(in->streams[astream]->codecpar->codec_id) : "no",
              rends.size());
    pkt = av_packet_alloc();
    frame = av_frame_alloc();
    if (!pkt || !frame) {
        if (out_err) *out_err = "分配 AVPacket/AVFrame 失败";
        return false;
    }
    started_ms = now_ms();
    return true;
}

bool TranscodeJob::Impl::write_packet(Renderer* r, AVPacket* p, bool video) {
    AVStream* st = video ? r->vst : r->ast;
    AVCodecContext* enc = video ? r->venc : r->aenc;
    p->stream_index = st->index;
    av_packet_rescale_ts(p, enc->time_base, st->time_base);
    const int written = p->size;
    const bool key = (p->flags & AV_PKT_FLAG_KEY) != 0;
    // 音视频分别编码，到达顺序不严格按 DTS 递增；交给复用器排队重排，
    // 否则 FLV 会报 "not in the proper order with respect to DTS" 并写失败。
    int ret = av_interleaved_write_frame(r->out, p);
    if (ret < 0) {
        set_error("推流失败(" + r->cfg.name + "): " + ff_err(ret));
        MLOG_ERROR("[%s] %s 写包失败 size=%d: %s", stream.c_str(), r->cfg.name.c_str(), p->size,
                   ff_err(ret).c_str());
        errors += 1;
        return false;
    }
    // av_interleaved_write_frame 会接管并重置 packet，统计必须在调用前取。
    if (video) {
        r->stat->video_frames += 1;
        r->stat->video_bytes += static_cast<uint64_t>(written);
        if (key) {
            r->stat->keyframes += 1;
        }
    } else {
        r->stat->audio_frames += 1;
        r->stat->audio_bytes += static_cast<uint64_t>(written);
    }
    return true;
}

bool TranscodeJob::Impl::drain_encoder(Renderer* r, AVCodecContext* enc, AVStream* st, bool video) {
    (void)st;
    AVPacket* p = av_packet_alloc();
    if (!p) {
        return false;
    }
    while (true) {
        int ret = avcodec_receive_packet(enc, p);
        if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) {
            break;
        }
        if (ret < 0) {
            set_error("编码失败: " + ff_err(ret));
            errors += 1;
            av_packet_free(&p);
            return false;
        }
        bool ok = write_packet(r, p, video);
        av_packet_unref(p);
        if (!ok) {
            av_packet_free(&p);
            return false;
        }
    }
    av_packet_free(&p);
    return true;
}

bool TranscodeJob::Impl::encode_video(Renderer* r, AVFrame* f) {
    // 抽帧：把输入时间戳换算到目标帧率的刻度上。
    // 输入是 RTC 转 RTMP 的实时流，时间戳有 ±1ms 抖动，直接按刻度取整会把
    // 相邻两帧映到同一刻度从而误丢帧；这里只有间隔小于 0.9 个帧周期才丢。
    int64_t pts_us = -1;
    int64_t pts = 0;
    if (f->pts == AV_NOPTS_VALUE) {
        pts = r->last_video_pts + 1;
    } else {
        pts_us = av_rescale_q(f->pts, vdec->time_base, AVRational{1, 1000000});
        pts = av_rescale_q(f->pts, vdec->time_base, r->venc->time_base);
    }
    if (pts <= r->last_video_pts) {
        int64_t min_gap_us = 900000 / (r->cfg.fps > 0 ? r->cfg.fps : 25);
        if (pts_us < 0 || pts_us - r->last_video_us < min_gap_us) {
            r->stat->video_dropped += 1;
            return true;
        }
        pts = r->last_video_pts + 1;
    }
    r->last_video_pts = pts;
    r->last_video_us = pts_us;

    AVFrame* src = f;
    if (f->width != r->cfg.width || f->height != r->cfg.height ||
        f->format != AV_PIX_FMT_YUV420P) {
        if (!r->sws || r->sws_src_w != f->width || r->sws_src_h != f->height ||
            r->sws_src_fmt != f->format) {
            sws_freeContext(r->sws);
            r->sws = sws_getContext(f->width, f->height, static_cast<AVPixelFormat>(f->format),
                                    r->cfg.width, r->cfg.height, AV_PIX_FMT_YUV420P, SWS_BILINEAR,
                                    nullptr, nullptr, nullptr);
            if (!r->sws) {
                set_error("sws_getContext 失败");
                errors += 1;
                return false;
            }
            r->sws_src_w = f->width;
            r->sws_src_h = f->height;
            r->sws_src_fmt = f->format;
            if (!r->scaled) {
                r->scaled = av_frame_alloc();
            }
            av_frame_unref(r->scaled);
            r->scaled->format = AV_PIX_FMT_YUV420P;
            r->scaled->width = r->cfg.width;
            r->scaled->height = r->cfg.height;
            int ret = av_frame_get_buffer(r->scaled, 0);
            if (ret < 0) {
                set_error("分配缩放帧失败: " + ff_err(ret));
                errors += 1;
                return false;
            }
        }
        sws_scale(r->sws, f->data, f->linesize, 0, f->height, r->scaled->data, r->scaled->linesize);
        src = r->scaled;
    }

    if (!r->in_ref) {
        r->in_ref = av_frame_alloc();
        if (!r->in_ref) {
            set_error("分配视频帧引用失败");
            errors += 1;
            return false;
        }
    }
    av_frame_unref(r->in_ref);
    int ret = av_frame_ref(r->in_ref, src);
    if (ret < 0) {
        set_error("引用视频帧失败: " + ff_err(ret));
        errors += 1;
        return false;
    }
    r->in_ref->pts = pts;
    if (r->need_idr) {
        // x264 看到 pict_type=I 会立刻插一个 IDR，花屏最多影响一帧而不是整个 GOP。
        r->in_ref->pict_type = AV_PICTURE_TYPE_I;
        r->need_idr = false;
        r->stat->forced_idr += 1;
    }
    ret = avcodec_send_frame(r->venc, r->in_ref);
    if (ret < 0) {
        set_error("[" + r->cfg.name + "] 送帧失败: " + ff_err(ret));
        errors += 1;
        return false;
    }
    return drain_encoder(r, r->venc, r->vst, true);
}

bool TranscodeJob::Impl::encode_audio(Renderer* r, AVFrame* f) {
    bool reconfigure =
        !r->swr || r->swr_in_rate != f->sample_rate || r->swr_in_fmt != f->format ||
        r->swr_in_channels != f->ch_layout.nb_channels;
    if (reconfigure) {
        swr_free(&r->swr);
        int ret = swr_alloc_set_opts2(&r->swr, &r->aenc->ch_layout, r->aenc->sample_fmt,
                                      r->aenc->sample_rate, &f->ch_layout,
                                      static_cast<AVSampleFormat>(f->format), f->sample_rate, 0,
                                      nullptr);
        if (ret < 0 || !r->swr) {
            set_error("swr 初始化失败: " + ff_err(ret));
            errors += 1;
            return false;
        }
        ret = swr_init(r->swr);
        if (ret < 0) {
            set_error("swr_init 失败: " + ff_err(ret));
            errors += 1;
            return false;
        }
        r->swr_in_rate = f->sample_rate;
        r->swr_in_fmt = static_cast<AVSampleFormat>(f->format);
        r->swr_in_channels = f->ch_layout.nb_channels;
        if (!r->resampled) {
            r->resampled = av_frame_alloc();
        }
    }

    int out_samples = static_cast<int>(av_rescale_rnd(
        swr_get_delay(r->swr, f->sample_rate) + f->nb_samples, r->aenc->sample_rate,
        f->sample_rate, AV_ROUND_UP));
    if (out_samples <= 0) {
        return true;
    }
    av_frame_unref(r->resampled);
    r->resampled->format = r->aenc->sample_fmt;
    av_channel_layout_copy(&r->resampled->ch_layout, &r->aenc->ch_layout);
    r->resampled->sample_rate = r->aenc->sample_rate;
    r->resampled->nb_samples = out_samples;
    int ret = av_frame_get_buffer(r->resampled, 0);
    if (ret < 0) {
        set_error("分配重采样帧失败: " + ff_err(ret));
        errors += 1;
        return false;
    }
    int got = swr_convert(r->swr, r->resampled->data, out_samples,
                          const_cast<const uint8_t**>(f->extended_data), f->nb_samples);
    if (got < 0) {
        set_error("swr_convert 失败: " + ff_err(got));
        errors += 1;
        return false;
    }
    r->resampled->nb_samples = got;

    // 重采样输出的样本数不固定，先入 FIFO，再按 AAC 帧长切分送编码器。
    if (av_audio_fifo_realloc(r->afifo, av_audio_fifo_size(r->afifo) + got) < 0) {
        set_error("音频 FIFO 扩容失败");
        errors += 1;
        return false;
    }
    if (av_audio_fifo_write(r->afifo, reinterpret_cast<void**>(r->resampled->data), got) < got) {
        set_error("音频 FIFO 写入失败");
        errors += 1;
        return false;
    }
    return send_audio_frames(r);
}

bool TranscodeJob::Impl::send_audio_frames(Renderer* r) {
    while (av_audio_fifo_size(r->afifo) >= r->aenc_frame_size) {
        if (!r->aframe) {
            r->aframe = av_frame_alloc();
            if (!r->aframe) {
                set_error("分配音频帧失败");
                errors += 1;
                return false;
            }
        }
        av_frame_unref(r->aframe);
        r->aframe->format = r->aenc->sample_fmt;
        av_channel_layout_copy(&r->aframe->ch_layout, &r->aenc->ch_layout);
        r->aframe->sample_rate = r->aenc->sample_rate;
        r->aframe->nb_samples = r->aenc_frame_size;
        int ret = av_frame_get_buffer(r->aframe, 0);
        if (ret < 0) {
            set_error("分配音频缓冲失败: " + ff_err(ret));
            errors += 1;
            return false;
        }
        ret = av_audio_fifo_read(r->afifo, reinterpret_cast<void**>(r->aframe->data),
                                 r->aenc_frame_size);
        if (ret < r->aenc_frame_size) {
            set_error("音频 FIFO 读取不足");
            errors += 1;
            return false;
        }
        r->aframe->pts = r->audio_samples;
        r->audio_samples += r->aenc_frame_size;
        ret = avcodec_send_frame(r->aenc, r->aframe);
        if (ret < 0) {
            set_error("[" + r->cfg.name + "] 音频送帧失败: " + ff_err(ret));
            errors += 1;
            return false;
        }
        if (!drain_encoder(r, r->aenc, r->ast, false)) {
            return false;
        }
    }
    return true;
}

void TranscodeJob::Impl::handle_video_frame(AVFrame* f) {
    for (auto& r : rends) {
        if (!encode_video(r.get(), f)) {
            stop = true;
            return;
        }
    }
}

void TranscodeJob::Impl::handle_audio_frame(AVFrame* f) {
    for (auto& r : rends) {
        if (!encode_audio(r.get(), f)) {
            stop = true;
            return;
        }
    }
}

nlohmann::json TranscodeJob::Impl::stats_json() const {
    int64_t now = now_ms();
    double uptime = static_cast<double>(now - started_ms) / 1000.0;
    nlohmann::json j;
    j["stream"] = stream;
    j["input"] = input_url(cfg, stream);
    j["running"] = running.load();
    j["started_ms"] = started_ms;
    j["uptime_s"] = uptime;
    j["last_frame_age_s"] =
        last_frame_ms.load() > 0 ? static_cast<double>(now - last_frame_ms.load()) / 1000.0 : -1.0;
    j["frames_in"] = frames_in.load();
    j["frames_decoded"] = frames_decoded.load();
    j["corrupt_frames"] = corrupt_frames.load();
    j["errors"] = errors.load();
    j["error"] = get_error();
    nlohmann::json engines = nlohmann::json::array();
    for (const auto& r : rends) {
        engines.push_back(r->stat->to_json(uptime));
    }
    j["engines"] = engines;
    return j;
}

bool TranscodeJob::Impl::flush_renderer(Renderer* r) {
    if (r->venc) {
        avcodec_send_frame(r->venc, nullptr);
        drain_encoder(r, r->venc, r->vst, true);
    }
    if (r->aenc) {
        // 收尾：FIFO 里不足一帧的样本补静音凑满，避免丢掉尾部音频。
        if (r->afifo) {
            int remaining = av_audio_fifo_size(r->afifo);
            if (remaining > 0 && remaining < r->aenc_frame_size) {
                int pad = r->aenc_frame_size - remaining;
                uint8_t* sil[AV_NUM_DATA_POINTERS] = {nullptr};
                if (av_samples_alloc(sil, nullptr, r->aenc->ch_layout.nb_channels, pad,
                                     r->aenc->sample_fmt, 0) >= 0) {
                    av_samples_set_silence(sil, 0, pad, r->aenc->ch_layout.nb_channels,
                                           r->aenc->sample_fmt);
                    av_audio_fifo_write(r->afifo, reinterpret_cast<void**>(sil), pad);
                    av_freep(&sil[0]);
                }
            }
            send_audio_frames(r);
        }
        avcodec_send_frame(r->aenc, nullptr);
        drain_encoder(r, r->aenc, r->ast, false);
    }
    if (r->out) {
        av_write_trailer(r->out);
    }
    return true;
}

void TranscodeJob::Impl::run() {
    running = true;
    int64_t last_log_ms = now_ms();

    while (!stop.load()) {
        int ret = av_read_frame(in, pkt);
        if (ret < 0) {
            // 推流端断开时 RTMP 读会直接返回 EIO，属于正常结束，不算错误。
            if (ret != AVERROR_EOF && ret != AVERROR(EIO)) {
                set_error("读取失败: " + ff_err(ret));
            }
            break;
        }
        if (pkt->stream_index == vstream) {
            frames_in += 1;
            ret = avcodec_send_packet(vdec, pkt);
            if (ret < 0 && ret != AVERROR(EAGAIN)) {
                errors += 1;
            }
            while ((ret = avcodec_receive_frame(vdec, frame)) == 0) {
                last_frame_ms = now_ms();
                if (frame_is_corrupt(frame)) {
                    // 坏帧整帧丢弃：编进去会让花屏进入参考帧，一直花到下一个 IDR。
                    corrupt_frames += 1;
                    for (auto& r : rends) {
                        r->need_idr = true;
                    }
                    av_frame_unref(frame);
                    continue;
                }
                frames_decoded += 1;
                handle_video_frame(frame);
                av_frame_unref(frame);
                if (stop.load()) {
                    break;
                }
            }
            if (ret != AVERROR(EAGAIN) && ret != AVERROR_EOF) {
                // 解码器直接报错（严重坏包）：记一次错误，并让下一帧刷新 IDR。
                errors += 1;
                for (auto& r : rends) {
                    r->need_idr = true;
                }
            }
        } else if (astream >= 0 && pkt->stream_index == astream) {
            ret = avcodec_send_packet(adec, pkt);
            if (ret < 0 && ret != AVERROR(EAGAIN)) {
                errors += 1;
            }
            while ((ret = avcodec_receive_frame(adec, frame)) == 0) {
                last_frame_ms = now_ms();
                handle_audio_frame(frame);
                av_frame_unref(frame);
                if (stop.load()) {
                    break;
                }
            }
        }
        av_packet_unref(pkt);

        int64_t now = now_ms();
        if (now - last_log_ms >= 10000) {
            last_log_ms = now;
            uint64_t idr = 0;
            for (auto& r : rends) {
                idr += r->stat->forced_idr.load();
            }
            MLOG_INFO("[%s] 已解码 %llu 帧，丢弃坏帧 %llu，强制IDR %llu，错误 %llu", stream.c_str(),
                      static_cast<unsigned long long>(frames_decoded.load()),
                      static_cast<unsigned long long>(corrupt_frames.load()),
                      static_cast<unsigned long long>(idr),
                      static_cast<unsigned long long>(errors.load()));
        }
    }

    for (auto& r : rends) {
        flush_renderer(r.get());
    }
    running = false;
    MLOG_INFO("[%s] 结束：解码 %llu 帧，丢弃坏帧 %llu，错误 %llu%s%s", stream.c_str(),
              static_cast<unsigned long long>(frames_decoded.load()),
              static_cast<unsigned long long>(corrupt_frames.load()),
              static_cast<unsigned long long>(errors.load()),
              get_error().empty() ? "" : "，原因：", get_error().c_str());
}

void TranscodeJob::Impl::close() {
    for (auto& r : rends) {
        if (r->out) {
            if (r->out->pb) {
                avio_closep(&r->out->pb);
            }
            avformat_free_context(r->out);
            r->out = nullptr;
        }
        avcodec_free_context(&r->venc);
        avcodec_free_context(&r->aenc);
        sws_freeContext(r->sws);
        r->sws = nullptr;
        swr_free(&r->swr);
        av_frame_free(&r->scaled);
        av_frame_free(&r->resampled);
        av_frame_free(&r->in_ref);
        av_frame_free(&r->aframe);
        av_audio_fifo_free(r->afifo);
        r->afifo = nullptr;
    }
    rends.clear();
    av_packet_free(&pkt);
    av_frame_free(&frame);
    avcodec_free_context(&vdec);
    avcodec_free_context(&adec);
    if (in) {
        avformat_close_input(&in);
    }
}

TranscodeJob::TranscodeJob() : impl_(new Impl()) {}

TranscodeJob::~TranscodeJob() {
    request_stop();
    join();
}

bool TranscodeJob::start(const ServiceConfig& cfg, const std::string& stream, std::string* err) {
    stream_ = stream;
    started_ms_ = now_ms();
    impl_->cfg = cfg;
    impl_->stream = stream;
    std::string local_err;
    if (!impl_->open(&local_err)) {
        impl_->set_error(local_err);
        if (err) *err = local_err;
        impl_->close();
        return false;
    }
    thread_ = std::thread([this]() {
        impl_->run();
        impl_->close();
    });
    return true;
}

void TranscodeJob::request_stop() { impl_->stop = true; }

void TranscodeJob::join() {
    if (thread_.joinable()) {
        thread_.join();
    }
}

bool TranscodeJob::running() const { return impl_->running.load(); }

bool TranscodeJob::finished() const { return !thread_.joinable() || !impl_->running.load(); }

std::string TranscodeJob::last_error() const { return impl_->get_error(); }

nlohmann::json TranscodeJob::to_json() const { return impl_->stats_json(); }

}  // namespace transcoder
