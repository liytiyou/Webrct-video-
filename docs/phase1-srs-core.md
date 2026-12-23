# 阶段一：SRS 内核增强（C++ 自研改造记录）

> 版本：**v0** ｜ 阶段一 ｜ 自研增量：业务代码 +732 / −5（17 文件），单测 +420 / −248（9 文件）

本文记录阶段一在 SRS 8 上做的四项自研改动、对应的单元测试与真实链路数据，并明确区分**上游 SRS 已有能力**与**自己写的代码**。

- 代码基线：SRS 8（`srs-develop/trunk`，Linux，GCC 15.2.0）
- 业务/测试台：`meet/`（Firefox 无头浏览器 + 弱网网关 + 测试页）
- 构建：`cd srs-develop/trunk && ./configure && make -j$(nproc)`
- 单测：`./configure --utest=on && make -j$(nproc) utest`，产物 `objs/srs_utest`

验收口径：每项改动满足 ①可运行 ②有单元测试 ③真实链路（弱网测试台）验证 ④有可对照的数据。

---

## 1. 上游能力与自研代码边界

| 能力 | 上游 SRS 已有（未改动其语义） | 本阶段自研 |
| --- | --- | --- |
| MP4/avcC 封装 | `SrsMp4Encoder`、`SrsMp4Muxer`、`SrsMp4AvccBox`；`copy_sequence_header()` 只在 SPS/PPS **完全相同**时忽略，否则报 `ERROR_MP4_AVCC_CHANGE` | 同分辨率下参数集刷新时**按 id 合并** SPS/PPS 到 avcC；id 复用但内容冲突才报错 |
| RTC 接收端 NACK | `SrsRtpNackForReceiver` 生成 NACK、`update_rtt()` 按 RTT 调间隔 | `SrsNackReceiverStat` 统计；按一轮请求数做**丢包压力退避** |
| RTC 发送端重传 | `SrsRtcSendTrack::on_recv_nack()` 普通重传 + RTX 重传，`fetch_rtp_packet()` 查缓存 | **过期包过滤**（1.5s）、**单包重传上限**（3 次）、`SrsNackSenderStat` 统计 |
| NACK 调试接口 | `/rtc/v1/nack/` 模拟器（`SRS_SIMULATOR`，默认关闭） | `/rtc/v1/stats/` 会话级统计导出 |
| 单元测试框架 | gtest 套件结构、`SRS_FORCE_PUBLIC4UTEST` 机制 | 修复条件编译导致的编译/链接失败；新增 NACK、DVR 用例 |

所有自研代码都集中在下列文件中，未改动上游协议语义：

- `trunk/src/kernel/srs_kernel_rtc_queue.hpp` / `.cpp`
- `trunk/src/app/srs_app_rtc_source.hpp` / `.cpp`
- `trunk/src/app/srs_app_rtc_conn.hpp` / `.cpp`
- `trunk/src/app/srs_app_rtc_server.hpp` / `.cpp`
- `trunk/src/app/srs_app_server.hpp` / `.cpp`
- `trunk/src/app/srs_app_rtc_api.hpp` / `.cpp`
- `trunk/src/kernel/srs_kernel_mp4.cpp`（仅 `copy_sequence_header` 与新增的 avcC 合并工具函数）
- `trunk/src/utest/`（修复 + 新增用例）

---

## 2. 改动一：DVR 录制中 avcC 参数集合并

### 2.1 现象

RTC 推流（RTC → RTMP → DVR，`meet/conf/srs.meet.conf` 打开 `rtc_to_rtmp` 与 `dvr`）在弱网下会触发编码器重配：浏览器重连、ABR 调码率、或编码器重新发 SPS/PPS。上游 SRS 的处理（简化后）是：

```cpp
// 上游逻辑（srs_kernel_mp4.cpp）
if (nb_sample == pavcc_.size() && bytes_equal(...)) return;      // 完全相同，忽略
if (width_ == format->width_ && height_ == format->height_) {
    return srs_error_new(ERROR_MP4_AVCC_CHANGE, ...);            // 同分辨率：直接失败
}
return srs_error_new(ERROR_MP4_AVCC_CHANGE, "doesn't support avcc change");
```

结果是参数集只要变一个字节（常见的是 level、VUI timing 变化，分辨率不变），DVR 写入就报错中断；即使文件能播出，`moov` 里的 avcC 也只描述旧参数集，新帧引用的 PPS id 在文件里不存在，播放端会报 `non-existing PPS 0 referenced`。

### 2.2 自研实现

位置：`trunk/src/kernel/srs_kernel_mp4.cpp`

| 函数 | 行号 | 作用 |
| --- | --- | --- |
| `srs_mp4_nal_ue` | 6968-6997 | 读取 NAL 头后的 ue(v) 字段（SPS/PPS id） |
| `srs_mp4_avcc_parse` | 6919 | 解析 avcC：header、SPS 列表、PPS 列表、扩展 |
| `srs_mp4_avcc_merge_sets` | 7003 | 按 id 合并参数集：id 相同且内容相同→跳过；id 相同内容不同→冲突；id 不同→追加 |
| `srs_mp4_avcc_merge` | 7043 | 重建 avcC（SPS/PPS 计数字段 5bit，超过 31 个丢弃最旧） |
| `SrsMp4Encoder::copy_sequence_header` | 7085-7117 | 同分辨率时调用合并，合并失败返回 `ERROR_MP4_AVCC_CHANGE`；分辨率变化仍返回错误（由上层切新文件） |

关键判断顺序：

1. 新 sequence header 与已写入的 avcC 完全一致 → 直接忽略（保持上游行为）。
2. 分辨率不变 → 合并参数集；SPS id 判定位 32（NAL 头 + profile + constraint + level 之后），PPS id 判定位 8。
3. 分辨率变化，或参数集 id 冲突 → 返回 `ERROR_MP4_AVCC_CHANGE`（复用上游错误码 3085），不写脏数据。

### 2.3 单元测试

- `KernelMp4Test.DvrCodecConfigChangeMidRecordingFails`（`trunk/src/utest/srs_utest_ai40.cpp:1462`）
  - 新 PPS 复用 id 0 但内容不同 → 写帧失败，且失败后 avcC 仍与已写样本一致（无脏改）。
  - 新 PPS 用另一个 id → 合并成功，avcC 中 PPS 计数变 2，样本数不变。
  - HEVC 换 hvcC、AAC 换 ASC → 仍按上游语义报错。
- `KernelMp4Test.DvrResentAvcAndAacSequenceHeadersAreIgnored`（同文件 1419）：重复发送相同 sequence header 不产生新样本。

### 2.4 真实链路数据

对 DVR 产物做**视频单轨**解码（`ffmpeg -v error -i <mp4> -an -f null -`），统计错误行数：

| run | 文件 | 视频解码错误 | 音频解码错误 |
| --- | --- | --- | --- |
| stats2（当前代码） | `pub-stats2_sd.1797429304777.mp4` | 0 | 27 |
| stats2（当前代码） | `pub-stats2_ld.1797429304816.mp4` | 0 | 27 |

视频侧 0 错误说明 avcC 与实际样本一致；音频错误是既有问题（见第 7 节），与本改动无关。

---

## 3. 改动二：接收端 NACK 统计与丢包压力自适应退避

### 3.1 上游行为

`SrsRtpNackForReceiver`（`trunk/src/kernel/srs_kernel_rtc_queue.cpp`）负责在发布侧检测丢包并生成 NACK：

- 每个缺失序号维护 `SrsRtpNackInfo`（生成时间、上次请求时间、请求次数）。
- 超过 `max_alive_time_` 或 `max_count_` 放弃并 `notify_drop_seq()`。
- `update_rtt()` 按 RTT 调整 `nack_interval_`。

上游没有任何计数导出，弱网下也无法观察"请求了多少、恢复了多少、放弃了多少"。

### 3.2 自研实现

`trunk/src/kernel/srs_kernel_rtc_queue.hpp:111` 新增：

```cpp
struct SrsNackReceiverStat {
    uint64_t nb_nack_packet_;     // 发出的 NACK 包数（RTCP NACK）
    uint64_t nb_seq_requested_;   // 请求次数（同一序号重试会累加）
    uint64_t nb_seq_recovered_;   // 曾经请求过、随后到达的序号数
    uint64_t nb_seq_timeout_;     // 超过 alive time / 次数上限而放弃的序号数
    uint64_t nb_seq_overflow_;    // 队列满被整队清空时丢弃的序号数
};
```

统计点（`srs_kernel_rtc_queue.cpp`）：

| 位置 | 行号 | 计数 |
| --- | --- | --- |
| `remove(seq)` | 239-252 | 请求过且到达 → `nb_seq_recovered_++` |
| `check_queue_size()` | 265-272 | 清空前 `nb_seq_overflow_ += queue_.size()` |
| `get_nack_seqs()` 超时分支 | 290-300 | `nb_seq_timeout_++` |
| `get_nack_seqs()` 请求分支 | 302-320 | `nb_seq_requested_++`，轮内计数 |
| 轮末 | 323-326 | 本轮有请求 → `nb_nack_packet_++` |

丢包压力退避（`get_nack_seqs()` 末尾，`srs_kernel_rtc_queue.cpp:330-335`）：

```cpp
const uint32_t high_water = 32;
if (nb_seq_this_round >= high_water) {
    opts_.nack_interval_ = srs_min(opts_.max_nack_interval_, opts_.nack_interval_ * 5 / 4);
} else if (nb_seq_this_round == 0 && opts_.nack_interval_ > base_nack_interval_) {
    opts_.nack_interval_ = srs_max(base_nack_interval_, opts_.nack_interval_ * 3 / 4);
}
```

- 一轮请求的缺失序号 ≥ 32 视为"持续严重丢包"，间隔放大 1/4（上限 `max_nack_interval_`），避免 NACK 风暴与拥塞互相放大。
- 一轮没有任何请求时，向构造时记录的基线 `base_nack_interval_` 收敛 1/4。
- 与上游 `update_rtt()` 是叠加关系：RTT 变化仍会调整间隔，退避只在其基础上做压力修正。

### 3.3 单元测试

`KernelRTCQueueTest.SrsRtpNackForReceiver_LossPacingAndStat`（`srs_utest_ai05.cpp:3634`）：

- 40 个缺失序号 → 一轮请求 40 次，`nb_nack_packet_=1`，间隔从 10ms 放大到 12.5ms。
- 40 个序号全部到达 → `nb_seq_recovered_=40`。
- 再跑一轮无请求 → 间隔回落到 10ms，NACK 包数不再增长。

`KernelRTCQueueTest.SrsRtpNackForReceiver_TimeoutAndOverflowStat`（同文件 3679）：

- 队列容量 2、插入 3 个序号 → 溢出计数 3。
- 一个序号超过 alive time → `nb_seq_timeout_=1`，并从队列移除；另一个正常请求。

### 3.4 真实链路数据（run `stats2`，弱网测试台）

接口 `/rtc/v1/stats/` 在测试结束时的发布侧累计值（同一序号可能被请求多次，故 `requested` 大于序号数）：

| 轨 | NACK 包 | 请求次数 | 恢复序号 | 放弃序号 | 队列溢出 |
| --- | --- | --- | --- | --- | --- |
| audio | 1198 | 5001 | 291 | 192 | 0 |
| video | 762 | 1127 | 85 | 27 | 0 |

解读：

- 测试覆盖 6 个阶段（正常 → 5% 丢包 → 15% 丢包 → 恢复），audio 的 NACK 请求量远大于 video，因为 Opus 包更小、包率更高，同样的丢包率下缺失序号更多。
- 溢出为 0，说明 4096 的接收队列在本场景足够。

---

## 4. 改动三：发送端过期包过滤与单包重传上限

### 4.1 上游行为

`SrsRtcSendTrack::on_recv_nack()`（`srs_app_rtc_source.cpp`）对播放者发来的每个 NACK 序号查环形缓存并重传（普通包或 RTX）。上游只校验序号是否命中，不考虑：

- 这个包已经发出很久，重传到达播放端时早已超过其抖动缓冲，纯属浪费上行；
- 同一个包被反复请求，可能是播放端卡住而不是真丢包。

### 4.2 自研实现

`trunk/src/app/srs_app_rtc_source.hpp:1141` 新增发送侧统计：

```cpp
struct SrsNackSenderStat {
    uint64_t nb_nack_request_;   // 收到的 NACK 序号请求数
    uint64_t nb_retransmitted_;  // 实际重传数（普通 + RTX）
    uint64_t nb_stale_;          // 超过 1.5s，过滤
    uint64_t nb_over_limit_;     // 同一序号重传已达 3 次，过滤
    uint64_t nb_miss_;           // 缓存未命中（已被环形缓冲覆盖）
};
```

实现（`srs_app_rtc_source.cpp`）：

| 位置 | 行号 | 内容 |
| --- | --- | --- |
| 构造函数 | 3817-3820 | `max_nack_age_ = 1500ms`，`max_resend_count_ = 3` |
| `on_nack_request(seq, cached)` | 3890-3913 | 依次判断 miss → stale → over_limit，返回是否允许重传 |
| `on_nack_answered(seq)` | 3915-3919 | 重传成功计数，并累加 `resend_count_[seq]` |
| `on_nack()` | 3987 | 缓存包时记录 `cache_time_[seq]` |
| `on_nack()` 清理 | 3986-4008 | 缓存条目超过 4096 时，按序号距离 > 2048 清理 `cache_time_` / `resend_count_` |
| `on_recv_nack()` | 4019-4029 | 先过滤再查包/重传；RTX 与普通发送成功后都调用 `on_nack_answered()` |

设计取舍：

- 过滤放在 `fetch_rtp_packet()` 之后、构造 RTX 之前，避免为被过滤的请求复制 payload。
- `cache_time_` 缺失按 stale 处理（缓存条目被裁剪等价于过旧）。
- 重传上限按"序号"计数，不区分普通与 RTX，防止两种通道交替绕过限制。

### 4.3 单元测试

`KernelRTCTest.NACKResendLimitAndStaleFilter`（`srs_utest_manual_rtc.cpp:1388`）：

- 缓存 seq 100，连续 3 次重传后第 4 次被 `over_limit` 拦截。
- `on_nack_request(200, false)` 计 miss。
- 把 `cache_time_[100]` 回拨 2s → 计 stale。

### 4.4 真实链路数据（run `stats2`，播放侧 video 轨）

| 指标 | 数值 | 占比 |
| --- | --- | --- |
| 收到 NACK 请求 | 792 | 100% |
| 实际重传 | 454 | 57.3% |
| 过期过滤（stale） | 15 | 1.9% |
| 超过重传上限 | 67 | 8.5% |
| 缓存未命中（miss） | 256 | 32.3% |

即 **42.7% 的 NACK 请求被过滤**（338/792），没有产生上行流量。其中 miss 占比最高：15% 丢包阶段播放端请求的序号，很多在发送侧的 1000 包环形缓存里已经被覆盖。

---

## 5. 改动四：`GET /rtc/v1/stats/` 统计接口

### 5.1 实现

| 文件 | 位置 | 内容 |
| --- | --- | --- |
| `srs_app_server.cpp` | 1427 | 注册路由 `/rtc/v1/stats/` → `SrsGoApiRtcStats` |
| `srs_app_server.hpp` / `.cpp` | 118、1439 | `ISrsRtcApiServer::rtc_sessions()`（默认返回空，避免破坏已有 Mock） |
| `srs_app_rtc_server.hpp` / `.cpp` | 381-395 | `SrsRtcSessionManager::sessions()` 遍历连接管理器并 `dynamic_cast` |
| `srs_app_rtc_conn.hpp` / `.cpp` | 629-672、2238-2252、2539-2567 | 发送侧/接收侧统计写入 JSON |
| `srs_app_rtc_api.hpp` / `.cpp` | 160、990-1042 | 处理器：遍历会话，输出 `sessions` 数组 |

线程安全：SRS 是单线程协程模型，`sessions()` 遍历期间不 yield（不涉及 I/O），因此无需额外加锁。

### 5.2 真实响应样本（run `stats2` 测试结束时抓取）

```json
{
  "code": 0,
  "sessions": [
    {
      "username": "w3w0v877:078fe72e",
      "cid": "9691239e",
      "publishers": [
        {
          "stream": "/rtc-netlab/pub-stats2",
          "tracks": [
            {"kind": "audio", "ssrc": 3894333838, "nack_packet": 1198, "requested": 5001, "recovered": 291, "timeout": 192, "overflow": 0},
            {"kind": "video", "ssrc": 1508130429, "nack_packet": 762, "requested": 1127, "recovered": 85, "timeout": 27, "overflow": 0}
          ]
        }
      ],
      "players": []
    },
    {
      "username": "6068f641:fea8f27f",
      "cid": "f3c4o3h5",
      "publishers": [],
      "players": [
        {
          "stream": "/rtc-netlab/pub-stats2",
          "tracks": [
            {"kind": "audio", "ssrc": 3894333838, "request": 0, "retransmitted": 0, "stale": 0, "over_limit": 0, "miss": 0},
            {"kind": "video", "ssrc": 1508130429, "request": 792, "retransmitted": 454, "stale": 15, "over_limit": 67, "miss": 256}
          ]
        }
      ]
    }
  ]
}
```

字段语义：

- `publishers[].tracks[]`：服务器作为**接收端**，向发布者发 NACK 的效果（抗上行丢包）。
- `players[].tracks[]`：服务器作为**发送端**，应答播放者 NACK 的效果（抗下行丢包）。

无会话时返回 `{"code":0,"sessions":[]}`，不阻塞 API 线程。

---

## 6. utest 套件修复

接手时 `make utest` 完全编不过，根因是测试文件与条件编译配置不一致（默认配置不编译 RTSP / GB28181，但测试文件无条件引用相关类型）：

| 问题 | 修复 |
| --- | --- |
| `srs_utest_ai44.cpp` 无条件使用 GB28181 的 `SrsMpegpsQueue` | 用 `#ifdef SRS_GB28181` 包裹该用例 |
| `MockInterruptableForRtcTcpConn`、`MockContextIdSetterForRtcTcpConn`、`MockProtocolReadWriterForTcpNetwork` 只在 RTSP/GB28181 文件里定义，却被默认编译的用例引用 | 移到公共的 `srs_utest_manual_mock.hpp/.cpp` |
| `srs_utest_ai22.cpp` 半部分 RTSP 用例无条件编译，且引用的 `MockEdgeIngester` 等在 RTSP 文件里 | include 与文件尾部 RTSP 用例段加 `#ifdef SRS_RTSP`；文件本身改为默认编译 |
| `auto/module_files.sh` 把 ai22 放在 `SRS_UTEST_RTSP_FILES` | 移到默认 `SRS_UTEST_FILES`，`SRS_UTEST_RTSP_FILES` 只保留 ai21 |

修复后默认配置 `./configure --utest=on && make utest` 可编译、可运行。

回归结果（本机）：

| 范围 | 用例数 | 结果 |
| --- | --- | --- |
| NACK 相关（`KernelRTCQueueTest.*` + `KernelRTCTest.NACK*`） | 14 | 全部通过 |
| DVR / Edge（`Dvr*:Edge*:*Dvr*`） | 104 | 全部通过 |
| 全量套件 | 4096 | 4092 通过，4 失败（均为环境相关，见下） |

全量套件运行日志：`meet/tests/results/utest-full.log`（`./objs/srs_utest`，无过滤器，耗时约 290s）；DVR/Edge 回归日志：`meet/tests/results/utest-dvr-edge.log`。

4 个失败用例的原因（与本阶段改动无关）：

| 用例 | 原因 | 验证 |
| --- | --- | --- |
| `KernelErrorTest.AssertBacktraceNamesCallers` | `addr2line` 在中文 locale 下输出“于”而不是“at”，用例按英文格式断言 | `LC_ALL=C` 复跑通过 |
| `KernelErrorTest.BacktraceFrameOfExportedFunctionResolves` | 同上 | `LC_ALL=C` 复跑通过 |
| `KernelErrorTest.AsanUnsymbolizedFrame_ResolvedNameLogged` | 同上 | `LC_ALL=C` 复跑通过 |
| `StTest.StUtimePerformance` | ASAN 构建下耗时阈值 100us 过严，实测 117~213us | 属性能阈值波动，非功能问题 |

---

## 7. 真实链路整体验证（run `stats2`）

测试命令：

```bash
cd meet
./scripts/stop.sh && ./scripts/start.sh
MEET_REAL_CAMERA=1 ./scripts/run_weaknet_test.sh stats2
```

报告：`meet/tests/results/weaknet-stats2.json`，`ok=true`，重连 0 次。

| 阶段 | 上行 kbps | 下行 kbps | 发送丢包 | 接收丢包 | RTT | 抖动 | 帧率 | 质量分 | ABR |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 正常网络 / 固定码率 | 185 | 185 | 0% | 0% | 7ms | 20ms | 19 | 100 | 关 |
| 5% 丢包 / 固定码率 | 211 | 189 | 0% | 3.12% | 191ms | 35ms | 20 | 78 | 关 |
| 5% 丢包 / ABR | 231 | 208 | 0% | 2.85% | 159ms | 26ms | 18 | 84 | L1 |
| 15% 丢包 / 固定码率 | 214 | 147 | 0% | 12.89% | 287ms | 68ms | 4 | 35 | 关 |
| 15% 丢包 / ABR | 130 | 79 | 0% | 16.12% | 506ms | 103ms | 5 | 15 | L7 |
| 恢复 / ABR | 96 | 94 | 0% | 0% | 109ms | 43ms | 12 | 62 | L4 |

说明：这是**单次 run 的阶段对照**（同一会话、同一网络条件下不同阶段的横向数据），不是"改动前 vs 改动后"的双跑 A/B。原因见第 8 节。

---

## 8. 已知问题与限制

1. **没有严格 A/B 对照**：过期过滤与重传上限默认开启且没有配置开关，无法在同一次构建里跑"关闭过滤"的对照组。当前数据是单次 run 的累计计数（例如 42.7% 的过滤比例），能说明改动在生效与量级，但不是同条件双跑对比。若要严格对照，需要增加配置项后跑两组。
2. **参数是经验值且硬编码**：`max_nack_age_ = 1500ms`、`max_resend_count_ = 3`、退避高水位 `32` 都写死在代码里，尚未做成配置文件项。
3. **统计只有累计值**：接口输出的是进程内累计计数，没有时间窗口/速率，也没有丢包率、抖动、RTT、TWCC 等 RTCP 质量指标。这些属于阶段一后续（RTCP 质量统计导出）。
4. **AAC 音频 DVR 解码错误（既有问题，未处理）**：DVR mp4 的音频轨解码有报错（stats2 两个文件各 27 条，主要是 `decode_band_types: Input buffer exhausted`），视频轨 0 错误。该问题在 avcC 改动之前的 run 中同样存在，与本次改动无关；后续可排查 Opus→AAC 转码写入链路。
5. **HEVC 未合并**：hvcC 参数集变化仍直接报错，只有 AVC 做了合并。
6. **重传计数按序号缓存**：`cache_time_` / `resend_count_` 在序号距离超过 2048 时清理，长时间不活跃的 track 内存占用可控，但清理依赖新包到达。

---

## 9. 复现步骤

```bash
# 1. 构建服务器
cd srs-develop/trunk
./configure && make -j$(nproc)

# 2. 构建并运行单测
./configure --utest=on && make -j$(nproc) utest
./objs/srs_utest --gtest_filter='KernelRTCQueueTest.*:KernelRTCTest.NACK*'
./objs/srs_utest --gtest_filter='Dvr*:Edge*:*Dvr*'

# 3. 恢复默认（非 ASAN）构建并启动测试台
./configure && make -j$(nproc)
cd ../../meet && ./scripts/stop.sh && ./scripts/start.sh

# 4. 弱网真实链路（约 3-4 分钟）
MEET_REAL_CAMERA=1 ./scripts/run_weaknet_test.sh <run_id>

# 5. 观察统计接口（测试进行中才有会话）
curl -s http://127.0.0.1:11985/rtc/v1/stats/ | python3 -m json.tool
```
