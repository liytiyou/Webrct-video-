#include "netgw/netem.h"

#include <algorithm>
#include <cmath>
#include <vector>

namespace netgw {
namespace {

int clamp_int(const nlohmann::json& j, const char* key, int def, int lo, int hi) {
    auto it = j.find(key);
    if (it == j.end() || it->is_null()) {
        return def;
    }
    int v = def;
    if (it->is_number()) {
        v = it->get<int>();
    } else if (it->is_boolean()) {
        v = it->get<bool>() ? 1 : 0;
    } else if (it->is_string()) {
        v = std::atoi(it->get<std::string>().c_str());
    } else {
        return def;
    }
    return std::max(lo, std::min(hi, v));
}

double clamp_double(const nlohmann::json& j, const char* key, double def, double lo, double hi) {
    auto it = j.find(key);
    if (it == j.end() || it->is_null()) {
        return def;
    }
    double v = def;
    if (it->is_number()) {
        v = it->get<double>();
    } else if (it->is_string()) {
        v = std::atof(it->get<std::string>().c_str());
    } else {
        return def;
    }
    if (!std::isfinite(v)) {
        return def;
    }
    return std::max(lo, std::min(hi, v));
}

ProfileData make_profile(const char* name, int delay_ms, int jitter_ms, double loss_pct,
                         int bandwidth_kbps) {
    ProfileData p;
    p.name = name;
    p.delay_ms = delay_ms;
    p.jitter_ms = jitter_ms;
    p.loss_pct = loss_pct;
    p.bandwidth_kbps = bandwidth_kbps;
    return p;
}

}  // namespace

ojson profile_to_json(const ProfileData& p) {
    ojson j;
    j["name"] = p.name;
    j["delay_ms"] = p.delay_ms;
    j["jitter_ms"] = p.jitter_ms;
    j["loss_pct"] = p.loss_pct;
    j["bandwidth_kbps"] = p.bandwidth_kbps;
    j["reorder_pct"] = p.reorder_pct;
    j["reorder_ms"] = p.reorder_ms;
    j["dup_pct"] = p.dup_pct;
    return j;
}

ojson builtin_profiles_json() {
    // 与 Python 版 PROFILES 完全一致的内置档位（used by 前端下拉/按钮）。
    static const std::vector<ProfileData> kProfiles = {
        make_profile("baseline", 0, 0, 0.0, 0),
        make_profile("mild", 40, 10, 1.0, 0),
        make_profile("moderate", 100, 30, 5.0, 1200),
        make_profile("severe", 200, 60, 15.0, 500),
        make_profile("extreme", 400, 120, 30.0, 250),
    };

    ojson out = ojson::object();
    for (const auto& p : kProfiles) {
        // 内置档位保持 Python 版的 5 个字段，前端按 name 直接展示。
        ojson item;
        item["name"] = p.name;
        item["delay_ms"] = p.delay_ms;
        item["jitter_ms"] = p.jitter_ms;
        item["loss_pct"] = p.loss_pct;
        item["bandwidth_kbps"] = p.bandwidth_kbps;
        out[p.name] = item;
    }
    return out;
}

bool find_builtin_profile(const std::string& name, ProfileData* out) {
    const ojson profiles = builtin_profiles_json();
    auto it = profiles.find(name);
    if (it == profiles.end()) {
        return false;
    }
    ProfileData p;
    p.name = name;
    p.delay_ms = (*it).value("delay_ms", 0);
    p.jitter_ms = (*it).value("jitter_ms", 0);
    p.loss_pct = (*it).value("loss_pct", 0.0);
    p.bandwidth_kbps = (*it).value("bandwidth_kbps", 0);
    if (out) {
        *out = p;
    }
    return true;
}

ProfileData profile_from_request(const nlohmann::json& j) {
    ProfileData p;  // 缺省即 baseline

    if (!j.is_object()) {
        return p;
    }

    std::string name = p.name;
    auto name_it = j.find("name");
    if (name_it != j.end() && name_it->is_string()) {
        name = name_it->get<std::string>();
    }
    if (name.size() > 32) {
        name.resize(32);
    }
    p.name = name;

    const bool has_fields = j.contains("delay_ms") || j.contains("jitter_ms") ||
                            j.contains("loss_pct") || j.contains("bandwidth_kbps") ||
                            j.contains("reorder_pct") || j.contains("reorder_ms") ||
                            j.contains("dup_pct");

    if (!has_fields) {
        ProfileData preset;
        if (find_builtin_profile(name, &preset)) {
            return preset;
        }
        return p;
    }

    p.delay_ms = clamp_int(j, "delay_ms", 0, 0, 5000);
    p.jitter_ms = clamp_int(j, "jitter_ms", 0, 0, 3000);
    p.loss_pct = clamp_double(j, "loss_pct", 0.0, 0.0, 100.0);
    p.bandwidth_kbps = clamp_int(j, "bandwidth_kbps", 0, 0, 200000);
    p.reorder_pct = clamp_double(j, "reorder_pct", 0.0, 0.0, 100.0);
    p.reorder_ms = clamp_int(j, "reorder_ms", 50, 0, 3000);
    p.dup_pct = clamp_double(j, "dup_pct", 0.0, 0.0, 100.0);
    return p;
}

TokenBucket::TokenBucket(int kbps) { reset(kbps); }

void TokenBucket::reset(int kbps) {
    kbps_ = std::max(0, kbps);
    rate_ = kbps_ * 1000.0 / 8.0;
    burst_ = std::max(rate_ * 0.2, 1600.0);
    tokens_ = burst_;
    last_us_ = 0;
}

bool TokenBucket::allow(size_t size, int64_t now_us) {
    if (rate_ <= 0.0) {
        return true;
    }
    if (last_us_ == 0) {
        last_us_ = now_us;
    }
    double elapsed = static_cast<double>(now_us - last_us_) / 1e6;
    if (elapsed < 0.0) {
        elapsed = 0.0;
    }
    last_us_ = now_us;
    tokens_ = std::min(burst_, tokens_ + elapsed * rate_);
    if (tokens_ >= static_cast<double>(size)) {
        tokens_ -= static_cast<double>(size);
        return true;
    }
    return false;
}

ojson Counters::to_json() const {
    ojson j;
    j["in_packets"] = in_packets;
    j["in_bytes"] = in_bytes;
    j["in_drops"] = in_drops;
    j["out_packets"] = out_packets;
    j["out_bytes"] = out_bytes;
    j["out_drops"] = out_drops;
    return j;
}

ApplyResult apply_profile(const ProfileData& p, size_t size, int64_t now_us,
                          double r_loss, double r_jitter, double r_dup, double r_reorder) {
    (void)size;
    (void)now_us;

    ApplyResult r;

    if (p.loss_pct > 0.0 && r_loss * 100.0 < p.loss_pct) {
        r.pass = false;
        return r;
    }

    double delay_ms = static_cast<double>(p.delay_ms);
    if (p.jitter_ms > 0) {
        // 均匀抖动，与 Python 的 random.uniform(-jitter, jitter) 同分布。
        delay_ms += (r_jitter * 2.0 - 1.0) * p.jitter_ms;
    }
    if (p.reorder_pct > 0.0 && r_reorder * 100.0 < p.reorder_pct) {
        delay_ms += p.reorder_ms;  // 被选中的包晚到，形成乱序
    }
    r.delay_sec = std::max(0.0, delay_ms / 1000.0);

    if (p.dup_pct > 0.0 && r_dup * 100.0 < p.dup_pct) {
        r.duplicate = true;
    }
    return r;
}

}  // namespace netgw
