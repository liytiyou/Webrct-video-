#ifndef NETGW_NETEM_H
#define NETGW_NETEM_H

#include <cstddef>
#include <cstdint>
#include <string>

#include "nlohmann/json.hpp"

namespace netgw {

using ojson = nlohmann::ordered_json;

// 弱网档位参数。前 5 个字段与 meet/netem/netem_gateway.py 完全一致；
// reorder_pct / reorder_ms / dup_pct 是 C++ 版新增的扩展能力（Python 版没有）。
struct ProfileData {
    std::string name = "baseline";
    int delay_ms = 0;
    int jitter_ms = 0;
    double loss_pct = 0.0;
    int bandwidth_kbps = 0;

    double reorder_pct = 0.0;  // 额外延迟 reorder_ms 的比例，制造乱序
    int reorder_ms = 50;
    double dup_pct = 0.0;  // 复制一份的比例，制造重复包
};

ojson profile_to_json(const ProfileData& p);
ojson builtin_profiles_json();
bool find_builtin_profile(const std::string& name, ProfileData* out);

// 解析 /api/profile 的请求体。
// 与 Python 版一致：未给出的数值字段归零；name 截断到 32 字符。
// 差异（有意改进）：只给 name 且命中内置档位时展开该档位，
// 这样 monitor 面板点预设按钮不会再被清零。
ProfileData profile_from_request(const nlohmann::json& j);

// 令牌桶：rate = kbps*1000/8 字节每秒，burst 取 200ms 流量（至少 1600B）。
class TokenBucket {
public:
    explicit TokenBucket(int kbps = 0);
    void reset(int kbps);
    bool allow(size_t size, int64_t now_us);
    int kbps() const { return kbps_; }

private:
    int kbps_ = 0;
    double rate_ = 0.0;
    double burst_ = 0.0;
    double tokens_ = 0.0;
    int64_t last_us_ = 0;
};

struct Counters {
    uint64_t in_packets = 0;
    uint64_t in_bytes = 0;
    uint64_t in_drops = 0;
    uint64_t out_packets = 0;
    uint64_t out_bytes = 0;
    uint64_t out_drops = 0;

    ojson to_json() const;
};

struct ApplyResult {
    bool pass = true;
    double delay_sec = 0.0;
    bool duplicate = false;  // 需要额外复制一份
};

// 纯函数形式便于单元测试：随机数由调用方取样传入，范围 [0,1)。
ApplyResult apply_profile(const ProfileData& p, size_t size, int64_t now_us,
                          double r_loss, double r_jitter, double r_dup, double r_reorder);

}  // namespace netgw

#endif  // NETGW_NETEM_H
