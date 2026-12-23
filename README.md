# SRS 音视频深度项目（v0 / v1 / v2）

以 SRS 8 为基座、面向 C++ 音视频实习面试的深度改造项目：先在内核里做真实改造（v0），再用 C++ 写出可替换 Python 的媒体服务（v1 转码、v2 弱网网关）。

## 版本表

| 版本 | 阶段 | 内容 | 自研增量 | 文档 |
| --- | --- | --- | --- | --- |
| **v0** | 阶段一 | SRS 内核增强：DVR avcC 参数集合并、NACK 收发统计与退避、RTC 会话统计接口 | 业务代码 +732 / −5（17 文件）<br>单测 +420 / −248（9 文件）<br>合计 +1152 / −253（26 文件，净增 899） | [phase1-srs-core.md](docs/phase1-srs-core.md) |
| **v1** | 阶段二 | FFmpeg C API 多档转码服务：一次解码 → sd/ld 双档编码 → 推回 SRS，带自动发现与 HTTP 控制 | ≈2110 行 | [phase2-transcoder.md](docs/phase2-transcoder.md) |
| **v2** | 阶段三 | C++ 弱网网关：替换 `netem_gateway.py`，协议/端口完全兼容，补乱序/重复/真实出方向统计 | ≈1919 行 | [phase3-netgw.md](docs/phase3-netgw.md) |

纯代码增量合计约 **5,350 行**（不含文档 899 行、不含第三方头文件）。逐文件统计口径见各文档首行与本文末「增量统计」。

## 目录结构

```
srs-develop/          SRS 8 源码（v0 的改造都在 trunk/src 下）
media/                v1 + v2 的 C++ 服务（独立 CMake 工程）
  common/             日志、时间、epoll HTTP 服务端（两服务共用）
  transcoder/         v1 多档转码服务
  netgw/              v2 弱网网关
  tests/              单测（自写断言框架）+ netgw_bench.py 压测脚本
  third_party/        nlohmann/json
meet/                 业务测试台（SRS 配置 + 会议前端 + 弱网自动化测试）
docs/                 v0/v1/v2 三份技术文档
```

## 构建

```bash
# v0：SRS（含单测）
cd srs-develop/trunk && ./configure && make -j$(nproc)
./configure --utest=on && make -j$(nproc) utest && ./objs/srs_utest

# v1 + v2：C++ 服务与单测
cd media && cmake -B build -DCMAKE_BUILD_TYPE=Release && cmake --build build -j$(nproc)
./build/bin/media_utest        # 30 用例 / 139 断言
```

依赖：FFmpeg 开发库（libavformat/libavcodec/libavutil/libswscale/libswresample）、libx264、cmake ≥ 3.16、g++ ≥ C++17。

## 运行

```bash
cd meet && ./scripts/start.sh     # SRS + v2 网关 + v1 转码 + 媒体索引
cd meet && ./scripts/stop.sh
```

| 服务 | 地址 |
| --- | --- |
| 站点（会议/监控/测试页） | http://127.0.0.1:18080 |
| SRS HTTP API | http://127.0.0.1:11985 |
| RTMP 推流 | rtmp://127.0.0.1:11935/rtc-netlab |
| RTC UDP / WHIP/WHEP | 18000 |
| v2 网关数据面 / 控制面 | UDP 19000 / http://127.0.0.1:19900 |
| v1 转码控制面 | http://127.0.0.1:19950 |

## 验证

```bash
# v0：SRS 单测 + 弱网自动化（Firefox 无头 + 真实摄像头）
cd srs-develop/trunk && ./objs/srs_utest
# v1 + v2：真实链路弱网测试（6 阶段，报告落 meet/tests/results/）
cd meet && MEET_REAL_CAMERA=1 ./scripts/run_weaknet_test.sh demo-1

# v2：C++ 与 Python 网关压测对照
python3 media/tests/netgw_bench.py --bin media/build/bin/netgw --tag cpp
python3 media/tests/netgw_bench.py --py meet/netem/netem_gateway.py --tag python

# v1：转码服务状态与手动建任务
curl http://127.0.0.1:19950/api/status
curl -X POST -H 'Content-Type: application/json' -d '{"stream":"pub-x","engines":["ld"]}' \
     http://127.0.0.1:19950/api/jobs
```

## 关键结论（数据见各文档）

- v0：弱网下 DVR 不再因 SPS/PPS 刷新中断，`moov` 内 avcC 覆盖新旧参数集，播放端无 `non-existing PPS`。
- v1：真实 RTC 流自动产出 `_sd`(640×360)/`_ld`(320×180)，HLS 三路 + DVR 三路落盘；20s 输入 sd 476 帧 0 丢帧、ld 精确 15fps，转码进程单核 8.5%。
- v2：2000pps×1200B 压测 C++ 交付 100% / 19.2Mbps / CPU 45.4%，Python 99.8% / 14.7Mbps / CPU 60.1%；真实链路 6 阶段弱网测试 `ok=true`、重连 0。

## 增量统计口径

- v0：`srs-develop.zip`（上游原始包）与 `srs-develop/trunk/src` 逐文件 `diff --numstat` 汇总；`utest/` 单列。
- v1/v2：`media/` 下自研源文件 `wc -l`；`common/` 与测试框架为两版共用，按各计一半摊分。
- 不含：`third_party/nlohmann`（约 1.1MB 头文件）、`build/`、`run/`、`tests/results/` 产物。