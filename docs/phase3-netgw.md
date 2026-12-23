# 阶段三：C++ 弱网网关（替换 netem_gateway.py）

> 版本：**v2** ｜ 阶段三 ｜ 自研增量：≈1919 行（`media/netgw` 1165 + 单测/压测 627 + 共用基建摊分）

阶段三用 C++ 重写 `meet/netem/netem_gateway.py`：同样的端口、同样的 HTTP 控制协议，进程内完成 UDP 转发与弱网注入，并补齐 Python 版没有的乱序、重复包和真实出方向统计。

- 代码位置：`media/netgw/`
- 构建：`cd media && cmake -B build && cmake --build build -j$(nproc)`，产物 `media/build/bin/netgw`
- 端口：数据面 UDP `19000` → SRS RTC `18000`；控制面 HTTP `19900`
- 启动：`meet/scripts/start.sh` 优先使用 `media/build/bin/netgw`，不存在时回退 `python3 netem/netem_gateway.py`；`stop.sh` 按 pid 文件优雅退出

---

## 1. 上游能力与自研代码边界

| 能力 | 上游/已有 | 自研 |
| --- | --- | --- |
| UDP 转发、NAT 式流隔离 | Python 版的逻辑（本阶段作为兼容基准） | 用 epoll + 每流上游 socket 重新实现 |
| 延迟/抖动/丢包/限速模型 | Python 的 `Profile.apply` + `TokenBucket` 语义 | 同分布重写为纯函数，便于单测 |
| 乱序、重复包 | 无 | 新增 `reorder_pct/reorder_ms/dup_pct` 与延迟堆 |
| 出方向真实统计 | Python 的 `out_packets/out_drops` 恒为 0 | 双向令牌桶 + 真实计数 |
| HTTP 控制面 | Python `asyncio.start_server` 手写 HTTP | 复用 `common/media_http` 的 epoll HTTP 服务端 |
| 测试报告落盘 | Python 写 `tests/results/` | 同路径、同命名，另加 `saved_at`/`netem_state` |

自研文件：

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `netgw/netem.h` / `.cpp` | 77 / 224 | 档位数据结构、JSON 序列化、请求解析与 clamp、令牌桶、统计、`apply_profile` 纯函数 |
| `netgw/netgw_server.h` / `.cpp` | 123 / 678 | epoll 网关主循环、Flow 管理、延迟队列、HTTP 控制面、报告落盘 |
| `netgw/netgw_main.cpp` | 63 | 命令行参数与启动 |
| `tests/test_netem.cpp` | 145 | 档位解析 / 令牌桶 / 注入规则单测（13 用例） |
| `tests/test_netgw_server.cpp` | 151 | 网关 HTTP 协议与报告落盘单测（5 用例） |
| `tests/netgw_bench.py` | 331 | 可复现压测脚本（C++/Python 双跑） |

---

## 2. 架构

```
浏览器 ──UDP──► 19000 ─┐                        ┌─► 18000 SRS RTC
                       │   Gateway（单线程）     │
                       │  epoll: udp_fd + N*up_fd + http_fd + signalfd
                       │  Flow: client → 一个上游 socket
                       │  Schedule: 最小堆 (due_us, seq)，延迟/乱序包在此排队
                       │  TokenBucket in/out（按 bandwidth_kbps）
                       └─────────────────────────┘
控制面 ◄──HTTP 19900── Gateway::handle_http（/api/state、/api/profile、/api/report …）
```

关键设计：

1. **单线程事件循环**：没有锁、没有线程切换。所有 socket 都是非阻塞，`epoll_wait` 的超时取“下一个定时包到期时间 / 100ms”中的较小值；
2. **每流一个上游 socket**：`connect()` 到 `127.0.0.1:18000`，内核自动回填源端口，等价于 Python 版的 NAT 语义；`flow_by_fd_` 把可读事件映射回 Flow；
3. **延迟用最小堆而不是每包一个定时器**：`Scheduled{due_us, seq, to_upstream, bytes}`，`seq` 保证同到期时间按入队顺序出队；出队时检查 `flow->closed`，流被回收后堆里的残留包直接丢弃；
4. **限速用双向令牌桶**：`rate = kbps*1000/8`，`burst = max(20% 流量, 1600 字节)`，限速时直接丢包（`in_drops`/`out_drops`），与内核 tc 的行为一致；
5. **生命周期**：`max_flows=512`，客户端 60s 无包回收（`reap`），客户端地址哈希表 + fd 表双向索引；
6. **优雅退出**：`signalfd` 接管 SIGINT/SIGTERM，主循环退出前关闭所有 fd。

### 2.1 弱网注入模型（`apply_profile` 纯函数）

```
丢包：  r_loss*100 < loss_pct                         → 丢弃
延迟：  delay = delay_ms + (r_jitter*2-1)*jitter_ms
乱序：  r_reorder*100 < reorder_pct                   → delay += reorder_ms
重复：  r_dup*100 < dup_pct                           → 同一份数据再入队一次
限速：  令牌不足 → 丢包；带宽 0 表示不限速
```

四个随机数由调用方传入（`std::mt19937_64`），因此注入规则可以完全用单测覆盖，不依赖 socket。

---

## 3. HTTP 协议（与 Python 版逐字段兼容）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/state` | 完整状态（前端轮询） |
| GET | `/api/health` | 同 `/api/state`（Python 版的别名） |
| GET | `/api/results/latest` | 最近一次测试报告，没有则 404 |
| POST | `/api/profile` | 切换档位，body 为档位对象或 `{"name":"severe"}` |
| POST | `/api/reset` | 恢复 baseline 并清零统计 |
| POST | `/api/report` | 测试报告落盘，返回 `{"ok":true,"file":"..."}` |
| OPTIONS | `*` | 204，CORS 预检 |

响应头与 Python 版一致：`Content-Type: application/json`、`Cache-Control: no-store`、`Access-Control-Allow-Origin: *`、`Connection: close`。

`/api/state` 字段：

```json
{
  "ok": true, "listen": "0.0.0.0:19000", "upstream": "127.0.0.1:18000", "uptime_s": 123.4,
  "profile": {"name":"severe","delay_ms":200,"jitter_ms":60,"loss_pct":15.0,"bandwidth_kbps":500,
              "reorder_pct":0.0,"reorder_ms":50,"dup_pct":0.0},
  "profiles": {"baseline":{...},"mild":{...},"moderate":{...},"severe":{...},"extreme":{...}},
  "flows": [{"client":"127.0.0.1:51234","age_s":12.3,"idle_s":0.1,
             "in_packets":100,"in_bytes":120000,"in_drops":2,
             "out_packets":98,"out_bytes":117600,"out_drops":0}],
  "totals": {"flows":1,"in_packets":100,"in_bytes":120000,"in_drops":2,
             "out_packets":98,"out_bytes":117600,"out_drops":0},
  "queued_packets": 3
}
```

内置档位（与前端 `room.js` 的按钮一致）：

| 档位 | delay | jitter | loss | bandwidth |
| --- | --- | --- | --- | --- |
| `baseline` | 0 | 0 | 0% | 不限 |
| `mild` | 40ms | 10ms | 1% | 不限 |
| `moderate` | 100ms | 30ms | 5% | 1200 kbps |
| `severe` | 200ms | 60ms | 15% | 500 kbps |
| `extreme` | 400ms | 120ms | 30% | 250 kbps |

### 3.1 与 Python 版的有意差异

| 项 | Python | C++ | 说明 |
| --- | --- | --- | --- |
| 乱序 / 重复 | 无字段 | `reorder_pct/reorder_ms/dup_pct` | 前端不传时为 0，行为与 Python 完全一致 |
| `totals.out_packets/out_drops` | 恒为 0 | 真实统计 | 前端 `monitor.js` 只做展示，不参与判断 |
| `queued_packets` | 无 | 延迟队列长度 | 观测抖动缓冲用 |
| 只传 `name` 且命中内置档位 | 其余字段清 0 | 展开成该档位的完整参数 | 兼容前端两种调用方式（`room.js` 传全字段，`monitor.js` 只传 name） |
| 限速实现 | asyncio 循环内令牌桶 | 同语义，但用微秒单调时钟 | 数值行为一致 |

---

## 4. 压力测试方法与对照数据

脚本 `media/tests/netgw_bench.py`，两种模式：

```bash
# 回声模式：本地 UDP echo server + 网关，客户端边发边收，统计 RTT/丢包/重复/乱序
python3 tests/netgw_bench.py --bin ./build/bin/netgw --tag cpp --out /tmp/bench-cpp.json
python3 tests/netgw_bench.py --py ../meet/netem/netem_gateway.py --tag python --out /tmp/bench-python.json
# 灌包模式：固定 2000pps × 1200B（≈19.2Mbps）打 10s，统计交付率与网关 CPU
python3 tests/netgw_bench.py --bin ./build/bin/netgw --only flood --flood
```

RTT 统计要点：客户端用独立接收线程**边发边收**，避免“发完再收”把等待时间算进 RTT（早期版本因此得到 463ms 的错误基线）。

### 4.1 注入精度与转发时延（1000 包 / 档位，端口对 19101→18101）

| 用例 | C++ p50 / p95 | C++ 实测注入 | Python p50 / p95 | Python 实测注入 |
| --- | --- | --- | --- | --- |
| baseline | 0.5 / 1.6 ms | 丢包 0% | 0.5 / 1.5 ms | 丢包 0% |
| delay100 | 200.6 / 203.2 ms | — | 201.9 / 203.8 ms | — |
| loss20 | 0.4 / 1.7 ms | 端到端丢失 37.7% | 0.5 / 0.8 ms | 端到端丢失 34.2% |
| bw200 | 0.5 / 1.3 ms | 丢失 95.8%（≈8Mbps 灌 200kbps） | 0.6 / 1.1 ms | 丢失 96.0% |
| reorder30 | 30.3 / 60.5 ms | **51.2% 乱序到达** | 0.6 / 0.9 ms | 0% |
| dup20 | 0.4 / 0.8 ms | **额外包 46.5%** | 0.6 / 1.1 ms | 0% |

说明：

- 双向注入，所以 delay100 的 RTT 是 200ms（上行 100 + 下行 100）；
- loss20 的端到端丢失≈`1-(1-0.2)²=36%`，实测 37.7% / 34.2% 都在统计误差内；
- reorder30 的“51.2% 乱序”是按序号检测到的乱序到达比例（双向各 30%，叠加后接近 51%），p50/p95 抬升来自被延后 50ms 的那部分包；
- dup20 的“46.5% 额外包”≈`1.2²-1=44%`；
- Python 版没有乱序/重复实现，两行 0% 就是“未实现”，不是“注入失败”。

### 4.2 吞吐与 CPU（2000pps × 1200B，10s）

| 指标 | C++ netgw | Python netem_gateway |
| --- | --- | --- |
| 发送包数 | 20000 | 20000 |
| 交付包数 | 20000（100%） | 19968（99.8%） |
| 吞吐 | 19.2 Mbps | 14.7 Mbps |
| 平均包速率 | 2.0 kpps | 1.5 kpps |
| 网关 CPU（`/proc/<pid>/stat`，占单核） | 45.4% | 60.1% |
| 脚本总耗时 | 10.0s | 13.0s |

结论：同样的灌包压力下，C++ 版交付率更高、CPU 低约 15 个百分点；Python 版因为 asyncio 每包一次调度 + 每包 `call_later`，尾部有约 3s 的排队积压（`elapsed_s` 13.01 vs 10.0）。

### 4.3 小包场景的 CPU 异常（如实记录）

排查中发现的非直觉现象（单向 1400pps、1200B，SRS 换成只收不回的 UDP sink）：

| 发送方式 | C++ CPU |
| --- | --- |
| 按包节流（1400pps） | 20.2% |
| 突发发送（1850pps，10s 内发完立即停） | 7.2% |
| 带回声、按包节流 | 36.1% |
| 带回声、突发发送 | 14.0% |

即“每包一次 epoll 唤醒”的模式比“突发发送”贵得多（按包唤醒约 180μs/次）。原因推测是每个延迟包都要构造 `Scheduled` 并做一次 `vector` 拷贝与堆操作，且每次唤醒要遍历所有 fd；本机 `perf_event_paranoid=4`、`ptrace` 被禁用，未能采样到火焰图，此项**尚未定位**，先原样记录。生产化的下一步是用 `recvmmsg/sendmmsg` 批量收发 + `io_uring`，减少每包系统调用与堆操作。

---

## 5. 真实链路验证

### 5.1 方法

`meet/scripts/run_weaknet_test.sh <run_id>` 拉起无头 Firefox（真实摄像头 + OpenH264），访问 `test.html?autorun=1&netem=1&run=<id>`。当前阶段计划针对“带宽不足”的拥塞场景：正常网络 → 600kbps 带宽（固定码率 / ABR）→ 300kbps 带宽（固定码率 / ABR）→ 恢复；对照组固定 2500kbps、720p30 采集，码率故意超过链路可用带宽。每个阶段采集 `getStats()` 的上行/下行码率、发送/接收丢包、RTT、抖动、帧率、质量分、卡顿次数与画面可用率，最后 `POST /api/report` 落盘。

> 下表是随机丢包档位（5% / 15%）的历史数据，用来验证网关的损伤注入与链路稳定性；随机丢包不是降码率能解决的问题，ABR 的收益要看带宽受限场景（见 5.4）。

### 5.2 结果（C++ 网关，run_id = netgw-cpp-3，2026-12-16）

| 阶段 | 上行 kbps | 下行 kbps | 发送丢包 | 接收丢包 | RTT | 抖动 | 帧率 | 质量分 | ABR |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 正常网络 / 固定码率 | 619 | 619 | 0% | 0% | 13ms | 17ms | 20 | 100 | 关 |
| 5% 丢包 / 固定码率 | 497 | 420 | 0% | 2.76% | 145ms | 28ms | 18 | 85 | 关 |
| 5% 丢包 / ABR | 211 | 186 | 0% | 3.2% | 178ms | 23ms | 15 | 79 | L2 |
| 15% 丢包 / 固定码率 | 201 | 142 | 0% | 10.43% | 260ms | 51ms | 14 | 40 | 关 |
| 15% 丢包 / ABR | 121 | 92 | 0% | 11.16% | 379ms | 48ms | 6 | 25 | L7 |
| 恢复 / ABR | 100 | 99 | 0% | 0.29% | 55ms | 15ms | 20 | 87 | L2 |

- `ok=true`、`netem=true`、`重连 0`，说明 C++ 网关在真实 WebRTC 链路上稳定；
- 接收丢包随档位单调上升（0% → 2.76% → 10.43%），RTT 从 13ms 抬到 379ms，与注入参数一致；
- 页面“弱网演练”面板调用的是同一套 `/api/profile`，切换档位即时生效；
- 报告与 `latest.json` 都落在 `meet/tests/results/`，`curl http://127.0.0.1:19900/api/results/latest` 可直接取回。

### 5.3 与 Python 网关的 A/B

`start.sh` 的切换是“文件存在即用 C++”，做 A/B 时两种方式都可以：

```bash
# 方式一：临时把 C++ 二进制挪走，start.sh 自动回退 Python
mv media/build/bin/netgw /tmp/netgw.bak && meet/scripts/start.sh
# 方式二：直接指定二进制跑压测
python3 media/tests/netgw_bench.py --bin media/build/bin/netgw --tag cpp
python3 media/tests/netgw_bench.py --py meet/netem/netem_gateway.py --tag python
```

两版 HTTP 协议一致，`monitor.js`/`room.js` 不需要任何改动就能在两种网关之间切换。

### 5.4 带宽受限场景：固定码率 vs ABR（run_id = 20261223175159，本机）

随机丢包不是降码率能解决的问题，所以治理效果的对照放在“带宽不足”的拥塞场景：固定 2500kbps、720p30 采集，链路带宽上限低于它，ABR 才有发挥空间（质量分已把帧率纳入主权重，避免“丢包低但画面冻住”被评高分）。

| 阶段 | 带宽上限 | 治理 | 上行 / 下行 | 接收丢包 | 帧率 | 质量分 | 画面可用率 |
|---|---|---|---|---|---|---|---|
| cap600-raw | 600kbps | 固定码率 | 1359 / 477 kbps | 12.5% | 0 fps | 12 | 0% |
| cap600-abr | 600kbps | ABR | 403 / 334 kbps | 1.7% | 9 fps | 58 | 60% |
| cap300-raw | 300kbps | 固定码率 | 1356 / 229 kbps | 15.3% | 0 fps | 2 | 0% |
| cap300-abr | 300kbps | ABR | 334 / 235 kbps | 1.6% | 16 fps | 57 | 80% |

同一台机器上重复跑，数值会随 CPU 占用波动（cap600-abr 质量分 50~77），但方向稳定：ABR 每档都显著高于固定码率，恢复阶段 1s 内回到 100 分。

---

## 6. 已知限制

1. **没有 TLS**：控制面是纯 HTTP，与 Python 版一致，只适合本机/内网演练；
2. **只支持 IPv4**：`ClientKey` 是 `{uint32 ip, uint16 port}`，IPv6 需要扩展；
3. **单线程**：单核打满即到上限，压测中 2000pps 已用 45% 单核；再多流场景应按 CPU 核数分片（SO_REUSEPORT）；
4. **没有队列上限**：高延迟档位 + 大流量时 `queued_packets` 会持续增长（内存换延迟），后续应加最大排队时长/包数；
5. **每包一次堆操作**：见 4.3，小包高频场景的 CPU 效率还有优化空间。
