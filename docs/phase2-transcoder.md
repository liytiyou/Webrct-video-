# 阶段二：FFmpeg C API 多档转码服务（C++ 自研）

> 版本：**v1** ｜ 阶段二 ｜ 自研增量：≈2110 行（`media/transcoder` 1893 + 单测 99 + 共用基建摊分）

阶段二用 C++ 直接调用 FFmpeg 的 libav* API，把 SRS 里的一路 RTC/RTMP 直播流实时转成多档低码率流再推回 SRS，替代 `meet/conf/srs.meet.conf` 里由 SRS 拉起的 `ffmpeg` 命令行子进程，并提供 HTTP 控制/状态接口。

- 代码位置：`media/`（与 `srs-develop/trunk`、`meet/` 平级）
- 构建：`cd media && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j$(nproc)`，产物 `media/build/bin/{transcoder,netgw,media_utest}`
- FFmpeg 版本：libavformat 62.3.100 / libavcodec 62.11.100 / libavutil 60.8.100 / libswscale 9.1.100 / libswresample 6.1.100
- 启动方式：`meet/scripts/start.sh`（`ENABLE_TRANSCODER=1` 时自动拉起），控制口 `http://127.0.0.1:19950`

验收口径与阶段一一致：可运行、有单元测试、真实链路验证、可对照的数据。

---

## 1. 上游能力与自研代码边界

| 能力 | FFmpeg / SRS 已有 | 本阶段自研 |
| --- | --- | --- |
| 解封装 / 解码 / 缩放 / 重采样 / 编码 / 封装 | `libavformat`、`libavcodec`、`libswscale`、`libswresample`、libx264、flv muxer | 只调用 API，不重复实现编解码 |
| 直播流管理、HLS/DVR、RTC↔RTMP 互转 | SRS（`rtc_to_rtmp`、`hls`、`dvr`） | 不碰，转码服务只负责“拉流→转码→推流” |
| 多档位编排、抽帧、时间戳重算 | 无（ffmpeg CLI 每档一个进程） | `TranscodeJob`：一次解码，多档独立编码/推流 |
| 流发现、任务生命周期、退避与回收 | 无（SRS 的 transcode 是静态配置） | `Service::scan()`：按 SRS HTTP API 自动发现、重启退避、停止回收 |
| 控制面 | 无 | HTTP API（状态/任务/引擎）与单测 |

自研代码全部在 `media/` 下：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `common/media_log.{h,cpp}` | 33 / 91 | 带毫秒时间戳、线程安全的日志（`MEDIA_LOG_LEVEL` 控制级别） |
| `common/media_time.h` | 33 | `now_us/now_ms/now_sec`、墙钟格式化 |
| `common/media_http.{h,cpp}` | 84 / 406 | epoll HTTP 服务端与请求/响应封装（netgw、transcoder 共用） |
| `transcoder/tc_config.{h,cpp}` | 60 / 259 | 档位与服务配置：环境变量、clamp、URL 拼接、流过滤 |
| `transcoder/tc_pipeline.{h,cpp}` | 46 / 813 | 单流转码任务：解封装/解码/缩放/编码/推流/统计 |
| `transcoder/tc_service.{h,cpp}` | 61 / 550 | 主循环、自动发现、任务表、HTTP 路由 |
| `transcoder/tc_main.cpp` | 104 | 命令行参数与启动 |
| `tests/test_transcoder_config.cpp` | 99 | 档位/URL/过滤相关单测 |
| `tests/netgw_bench.py` | 331 | 网关压测脚本（阶段三使用，见 phase3 文档） |

---

## 2. 架构

### 2.1 进程与线程模型

```
                 ┌──────────────────── Service（主线程） ────────────────────┐
 SRS HTTP API ──►│ scan 每 2s：GET /api/v1/streams/ → pick_streams()          │
 (11985)         │ epoll：HTTP 控制口 19950 + signalfd(SIGINT/SIGTERM)       │
                 │ 任务表 jobs_：stream → TranscodeJob                       │
                 └───────────────┬──────────────────────────────────────────┘
                                 │ 每路流一个 std::thread
                 ┌───────────────▼────────────── TranscodeJob ──────────────┐
 RTMP 拉流 ─────►│ av_read_frame → h264 解码（一次）                          │
 (11935)         │   ├─ sd：sws 缩放 640×360 → libx264 700k → RTMP 推流      │
                 │   └─ ld：sws 缩放 320×180 → libx264 300k → RTMP 推流      │
                 └──────────────────────────────────────────────────────────┘
```

- 主线程只做 epoll 与任务管理，转码线程各自持有独立的解封装/编码上下文，互不阻塞；
- 一个任务对应一路输入流，档位之间只共享“解码后的一帧原始画面”，每档各自缩放、编码、封包、推流；
- 退出时主线程写 `running_=false`，各任务线程在 `av_read_frame` 返回后自然结束，`join` 后统一释放。

### 2.2 单流处理链（`tc_pipeline.cpp`）

1. `avformat_open_input(rtmp://127.0.0.1:11935/<app>/<stream>)` + `avformat_find_stream_info`；
2. 找到第一条视频/音频流，打开 h264/aac 解码器；
3. 对每个档位 `open_renderer()`：建编码器（libx264 + aac）、按需建 `SwsContext`、`SwrContext`，`avformat_alloc_output_context2("flv")` + `avio_open2(rw_timeout=5s)` + `avformat_write_header`；
4. 主循环 `av_read_frame` → 视频送 `encode_video`，音频送 `encode_audio`；
5. 每档编码出的包经 `av_packet_rescale_ts` 换算到输出流时基后 `av_interleaved_write_frame`；
6. 输入结束 → 各档 `avcodec_send_frame(nullptr)` 冲刷编码器 → `av_write_trailer` → 关闭。

### 2.3 编码参数（默认档位）

| 档位 | 分辨率 | 视频码率 | 帧率 | GOP | 音频 | x264 参数 |
| --- | --- | --- | --- | --- | --- | --- |
| `sd` | 640×360 | 700 kbps | 24 | 2s | AAC 64k / 44100 / 单声道 | `preset=ultrafast tune=zerolatency profile=main threads=1 max_b_frames=0` |
| `ld` | 320×180 | 300 kbps | 15 | 2s | AAC 48k / 44100 / 单声道 | 同上 |

CBR 通过 `bit_rate` + `rc_min_rate` + `rc_max_rate` + `rc_buffer_size` 设置；`AV_CODEC_FLAG_GLOBAL_HEADER` 打开，让 SPS/PPS 进 FLV 头。像素格式固定 `yuv420p`，宽高强制偶数。

---

## 3. 实现中踩到的四个坑（也是本阶段的技术含量所在）

### 3.1 AAC 必须按 1024 样本重新分帧

AAC 编码器要求每次送帧的 `nb_samples` 等于 `frame_size`（1024），否则报
`frame_size (1024) was not respected for a non-last frame` 并返回 `EINVAL`。
重采样输出的样本数是任意的，因此不能直接送编码器。

自研处理：`AVAudioFifo` 缓冲重采样结果，按 `aenc->frame_size` 切整帧送编码，PTS 用“输出样本计数”而不是输入时间戳；收尾时把 FIFO 里不足一帧的样本补静音凑满再冲刷。

```cpp
if (av_audio_fifo_write(r->afifo, reinterpret_cast<void**>(r->resampled->data), got) < got) { ... }
return send_audio_frames(r);   // while (fifo >= frame_size) 取整帧 → send_frame → receive_packet
```

### 3.2 多档共振：不要修改共享解码帧的 PTS

最初的实现直接把 `frame->pts` 改成目标帧率刻度再送编码器。由于多个档位拿到的是**同一个** `AVFrame`，第一档改写后，第二档读到的已经是“1/24 刻度”的 PTS，再按 1/15 换算就变成 0/1 来回跳，`ld` 档几乎全部被判为重复帧丢弃（实测 912 帧只输出 15 帧）。

修复：用 `av_frame_ref` 做引用拷贝，只改拷贝的 PTS：

```cpp
av_frame_unref(r->in_ref);
av_frame_ref(r->in_ref, src);   // 共享像素缓冲，零拷贝
r->in_ref->pts = pts;
avcodec_send_frame(r->venc, r->in_ref);
```

### 3.3 时间戳：负 DTS 与交织顺序

- AAC 编码器有 `initial_padding=1024` 样本的编码延迟，输出首包 PTS 为负，FLV 直接拒绝；自研处理是让音频样本计数从 `initial_padding` 起算，保证首包 DTS=0，同时给复用器设 `avoid_negative_ts = AVFMT_AVOID_NEG_TS_MAKE_ZERO`；
- 音视频分别编码，到达顺序不保证 DTS 递增；改用 `av_interleaved_write_frame` 让复用器排队重排，并把 `max_interleave_delta` 从默认 10s 收到 200ms，避免实时流被交织缓冲拖高延迟。

### 3.4 抽帧策略：按 0.9 个帧周期判定，而不是简单取整

输入是 RTC 转 RTMP 的实时流，时间戳有 ±1ms 抖动。若直接把时间戳换算到目标帧率刻度、`pts <= 上一帧` 就丢帧，相邻两帧会频繁落到同一刻度，实测 24fps 输入只输出 16fps。

自研策略：只有“距上一帧的时间差 < 0.9 个帧周期”才丢帧，否则把输出 PTS 顺延一帧。效果（640×360@24 输入，20s）：

| 档位 | 解码帧 | 输出帧 | 丢帧 | 实际帧率 |
| --- | --- | --- | --- | --- |
| sd（24fps） | 476 | 476 | 0 | 24.0 |
| ld（15fps） | 476 | 298 | 178 | 15.0 |

---

## 4. 自动发现与任务生命周期

`Service::scan()` 每 `scan_interval_ms`（默认 2000ms）执行一次：

1. 阻塞式 HTTP GET `http://127.0.0.1:11985/api/v1/streams/?count=...`（800ms 超时，独立实现，不引第三方 HTTP 客户端）；
2. 过滤 `app == rtc-netlab`、`name` 以 `pub-` 开头、`publish.active == true` 的流；
3. **排除自己的产物**：名字以 `_<engine>` 结尾的流（`pub-x_sd`、`pub-x_ld`）不作为输入，否则会级联转码；
4. 新流 → `create_job()`：拉 `rtmp://127.0.0.1:11935/<app>/<stream>`，推 `<stream>_sd` / `<stream>_ld`；
5. 任务结束 → `restart_backoff_ms`（默认 5000ms）内不重建，避免推流端闪断导致反复拉起编码器；
6. 连续两次扫描都看不到的流 → 停任务、`join`、释放资源（容忍一次抖动）；
7. 通过 HTTP 手动创建的任务记入 `manual_jobs_`，不参与自动回收（名字可以不带 `pub-` 前缀）。

日志里可以看到完整生命周期：

```
[transcoder] 发现新流: pub-netgw-cpp-2
[transcoder] 转码任务已启动: pub-netgw-cpp-2 (sd, ld)
[transcoder] 输入流已停止，回收任务: pub-netgw-cpp-2
```

---

## 5. HTTP 接口（控制口 19950）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | `{"ok":true,"uptime_s":...}` |
| GET | `/api/status` | 服务配置 + 任务明细 + 汇总 |
| GET | `/api/state` | `/api/status` 的别名（与网关命名保持一致） |
| GET | `/api/jobs` | 仅任务列表 |
| GET | `/api/engines` | 默认档位参数 |
| POST | `/api/jobs` | 手动建任务，body：`{"stream":"pub-x","engines":["ld"]}`，`engines` 可省略（用默认档位），元素可以是档位名或档位对象 |
| POST | `/api/jobs/stop` | 停掉全部任务 |
| DELETE | `/api/jobs/<stream>` | 停掉指定任务 |
| DELETE | `/api/jobs` | 停掉全部任务 |

`/api/status` 返回示例（截断）：

```json
{
  "ok": true,
  "service": {
    "listen": "0.0.0.0:19950", "srs_api": "http://127.0.0.1:11985",
    "srs_rtmp": "rtmp://127.0.0.1:11935", "app": "rtc-netlab", "prefix": "pub-",
    "auto": true, "scan_interval_ms": 2000, "uptime_s": 48.9,
    "engines": [{"name":"sd","width":640,"height":360,"vbitrate_kbps":700,"fps":24,...}]
  },
  "jobs": [{
    "stream": "pub-x", "running": true, "frames_decoded": 476, "errors": 0,
    "engines": [{"name":"sd","video_frames":476,"video_dropped":0,"audio_frames":853,
                 "avg_kbps":882,"keyframes":10,"video_bytes":...,"audio_bytes":...}]
  }],
  "totals": {"jobs":1,"running":1,"video_frames":476,"audio_frames":853,"bytes":...,"errors":0}
}
```

手工验证（已实测）：

```bash
# 手动建任务（只转 ld 档）
curl -X POST -H 'Content-Type: application/json' \
     -d '{"stream":"manual-keep","engines":["ld"]}' http://127.0.0.1:19950/api/jobs
# 删除任务
curl -X DELETE http://127.0.0.1:19950/api/jobs/manual-keep
# 不存在的流 / 缺参数都会返回 ok=false + error，不会留下脏任务
```

---

## 6. 配置

命令行：`--http --srs-api --srs-rtmp --app --prefix --engines --scan-ms --auto/--no-auto`

环境变量（与 `start.sh` 对齐）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `TC_HTTP` | `0.0.0.0:19950` | 控制口监听 |
| `TC_SRS_API` | `http://127.0.0.1:11985` | SRS HTTP API |
| `TC_SRS_RTMP` | `rtmp://127.0.0.1:11935` | 拉流/推流地址前缀 |
| `TC_APP` / `TC_PREFIX` | `rtc-netlab` / `pub-` | 流过滤 |
| `TC_AUTO` | `1` | 自动发现开关 |
| `TC_SCAN_MS` | `2000` | 扫描间隔 |
| `TC_RESTART_BACKOFF_MS` | `5000` | 重启退避 |
| `TC_ENGINES` | `sd,ld` | 启用哪些内置档位（逗号分隔的档位名，自定义参数走 `POST /api/jobs` 的档位对象） |

`meet/conf/srs.meet.conf` 中 SRS 自带的转码已关闭（`transcode { enabled off; }`），同一路流不会出现两套产物。

---

## 7. 单元测试

`media/tests` 自带轻量断言框架（`test_util.h`），CMake/CTest 驱动：

```
cd media/build && ctest --output-on-failure     # 或直接 ./bin/media_utest
共 30 个用例，139 个断言，0 个失败
```

覆盖范围（与转码相关的部分）：

| 用例组 | 断言点 |
| --- | --- |
| `test_transcoder_config` | 默认档位参数、码率/尺寸 clamp、奇数宽高拒绝、非法 profile 拒绝、`TC_ENGINES` CSV 解析、输入/输出 URL 拼接、`pick_streams` 过滤、档位 JSON 序列化 |
| `test_http` | epoll + `HttpServer` 端到端请求、405/404/400/413 状态码、响应头格式 |
| `test_netgw_server` | 网关状态 JSON 形状、档位切换、报告落盘（阶段三） |

转码流水线本身属于“必须真实链路验证”的部分（编码器行为无法用单测覆盖），验证见下节。

---

## 8. 真实链路验证

### 8.1 环境

`start.sh` 同时拉起 SRS（站点 18080 / RTMP 11935 / API 11985 / RTC UDP 18000）、C++ 弱网网关（19000/19900）、C++ 转码服务（19950），SRS 自带的 ffmpeg 转码已关闭。

### 8.2 真实 RTC 推流（Firefox 无头 + 真实摄像头）

跑 `meet/scripts/run_weaknet_test.sh`（弱网自动化测试同时会推一路 `pub-<run_id>`），转码服务在 2s 内自动建任务并产出两档：

```
pub-netgw-cpp-2          640×480（RTC 源）
pub-netgw-cpp-2_sd       640×360  h264 + aac
pub-netgw-cpp-2_ld       320×180  h264 + aac
```

`ffprobe` 校验 DVR 产物：

| 文件 | 分辨率 | 帧率 | 平均码率 |
| --- | --- | --- | --- |
| `pub-netgw-cpp-2_sd.*.mp4` | 640×360 | 8.86fps（弱网阶段源帧率下降） | 322 kbps（低运动画面） |
| `pub-netgw-cpp-2_ld.*.mp4` | 320×180 | 7.3fps（同上） | — |

HLS 三路播放列表同时生成：`pub-netgw-cpp-2.m3u8`、`..._sd.m3u8`、`..._ld.m3u8`，DVR 也会分别落盘三路 mp4。

### 8.3 合成源定量测试（640×360@24 / 1.5Mbps / AAC 64k）

| 指标 | 数值 |
| --- | --- |
| 解码帧（20s） | 476（≈24fps） |
| sd 输出 | 476 帧 / 0 丢帧 / 882 kbps（含音频） |
| ld 输出 | 298 帧 / 178 丢帧 / 403 kbps（含音频） |
| 转码进程 CPU | 8.5%（单核占比，4 核机器；`/proc/<pid>/stat` 的 utime+stime / 墙钟） |
| 写包错误 | 0 |

对照：SRS 内置 transcode 是**每档一个 ffmpeg 子进程**，两档就要解码两次、进程间无共享；本实现一次解码多档编码，CPU 与内存占用随档位数的增长更平缓。

### 8.4 已知问题（如实记录）

1. 输出码率会略高于目标（882 kbps vs 700+64 目标），原因是 `ultrafast + zerolatency` 的 CBR 在低运动画面下仍以关键帧/码控缓冲为主，短窗口统计偏高；长时平均会回落。
2. 输出帧率跟随输入时间戳：弱网下源帧率掉到 8fps 时，转码产物也是 8fps（不做补帧）。这是直播转码的常见取舍——补帧只会放大带宽而不增加信息量。
3. 未做 B 帧、未开硬件编码（无 `h264_nvenc/vaapi`），CPU 余量还很大（8.5%），后续可以按机器能力加硬件档位。
4. SRS 侧 `rtc_to_rtmp` 在丢包时会丢 NALU，转码日志会出现 `non-existing PPS` 之类的解码告警；属于上游链路问题，不影响任务继续。
5. 转码推回 SRS 的流名固定为 `<stream>_<engine>`；若要改命名规则，需同步 `srs.meet.conf` 的 HLS/DVR 配置与前端播放页。
