#include <string>

#include "netgw/netem.h"
#include "nlohmann/json.hpp"
#include "tests/test_util.h"

using netgw::ApplyResult;
using netgw::ProfileData;
using netgw::TokenBucket;

TEST(NetemProfileClamp) {
    nlohmann::json j = {
        {"name", "custom"},       {"delay_ms", 99999},   {"jitter_ms", -3},
        {"loss_pct", 150.0},      {"bandwidth_kbps", -5},
    };
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.name, std::string("custom"));
    CHECK_EQ(p.delay_ms, 5000);
    CHECK_EQ(p.jitter_ms, 0);
    CHECK_EQ(p.loss_pct, 100.0);
    CHECK_EQ(p.bandwidth_kbps, 0);
}

TEST(NetemProfileNameTruncated) {
    nlohmann::json j = {{"name", std::string(40, 'x')}, {"delay_ms", 1}};
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.name.size(), static_cast<size_t>(32));
}

TEST(NetemProfilePresetExpansion) {
    // 只给 name 时展开内置档位（相对 Python 版的有意改进，见文档）。
    nlohmann::json j = {{"name", "moderate"}};
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.delay_ms, 100);
    CHECK_EQ(p.jitter_ms, 30);
    CHECK_EQ(p.loss_pct, 5.0);
    CHECK_EQ(p.bandwidth_kbps, 1200);
}

TEST(NetemProfileUnknownNameOnlyIsBaseline) {
    nlohmann::json j = {{"name", "not-exist"}};
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.delay_ms, 0);
    CHECK_EQ(p.loss_pct, 0.0);
    CHECK_EQ(p.bandwidth_kbps, 0);
}

TEST(NetemProfileExplicitFieldsOverridePreset) {
    // 给了数值字段就按字段走，不会再套内置档位（与 Python 版一致）。
    nlohmann::json j = {{"name", "mild"}, {"delay_ms", 10}};
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.delay_ms, 10);
    CHECK_EQ(p.jitter_ms, 0);
    CHECK_EQ(p.loss_pct, 0.0);
}

TEST(NetemProfileExtensions) {
    nlohmann::json j = {{"delay_ms", 0}, {"reorder_pct", 20.0}, {"reorder_ms", 80}, {"dup_pct", 3.0}};
    ProfileData p = netgw::profile_from_request(j);
    CHECK_EQ(p.reorder_pct, 20.0);
    CHECK_EQ(p.reorder_ms, 80);
    CHECK_EQ(p.dup_pct, 3.0);
}

TEST(NetemApplyLoss) {
    ProfileData p;
    p.loss_pct = 50.0;
    CHECK(!netgw::apply_profile(p, 100, 0, 0.49, 0.5, 0.5, 0.5).pass);
    CHECK(netgw::apply_profile(p, 100, 0, 0.51, 0.5, 0.5, 0.5).pass);
}

TEST(NetemApplyJitter) {
    ProfileData p;
    p.delay_ms = 100;
    p.jitter_ms = 50;

    ApplyResult low = netgw::apply_profile(p, 100, 0, 0.9, 0.0, 0.9, 0.9);
    ApplyResult mid = netgw::apply_profile(p, 100, 0, 0.9, 0.5, 0.9, 0.9);
    ApplyResult high = netgw::apply_profile(p, 100, 0, 0.9, 1.0, 0.9, 0.9);
    CHECK_NEAR(low.delay_sec, 0.050, 1e-9);
    CHECK_NEAR(mid.delay_sec, 0.100, 1e-9);
    CHECK_NEAR(high.delay_sec, 0.150, 1e-9);
}

TEST(NetemApplyNegativeDelayClamped) {
    ProfileData p;
    p.delay_ms = 0;
    p.jitter_ms = 100;
    ApplyResult r = netgw::apply_profile(p, 100, 0, 0.9, 0.0, 0.9, 0.9);
    CHECK_NEAR(r.delay_sec, 0.0, 1e-9);
}

TEST(NetemApplyReorderAndDuplicate) {
    ProfileData p;
    p.reorder_pct = 100.0;
    p.reorder_ms = 50;
    p.dup_pct = 100.0;

    ApplyResult r = netgw::apply_profile(p, 100, 0, 0.9, 0.5, 0.5, 0.1);
    CHECK(r.pass);
    CHECK_NEAR(r.delay_sec, 0.05, 1e-9);
    CHECK(r.duplicate);

    p.dup_pct = 0.0;
    p.reorder_pct = 0.0;
    ApplyResult plain = netgw::apply_profile(p, 100, 0, 0.9, 0.5, 0.5, 0.1);
    CHECK(!plain.duplicate);
    CHECK_NEAR(plain.delay_sec, 0.0, 1e-9);
}

TEST(NetemTokenBucket) {
    // 80kbps => 10000 B/s，burst = max(2000, 1600) = 2000 字节
    TokenBucket b(80);
    CHECK(b.allow(1500, 1000000));
    CHECK(!b.allow(600, 1000000));
    // 10ms 累积 100 字节，加上剩余 500 = 600
    CHECK(b.allow(600, 1010000));
    CHECK(!b.allow(1, 1010000));
}

TEST(NetemTokenBucketUnlimited) {
    TokenBucket b(0);
    CHECK(b.allow(100000, 1000));
    CHECK(b.allow(100000, 1001));
}

TEST(NetemBuiltinProfiles) {
    netgw::ojson profiles = netgw::builtin_profiles_json();
    CHECK_EQ(profiles.size(), static_cast<size_t>(5));
    CHECK_EQ(profiles["mild"]["delay_ms"].get<int>(), 40);
    CHECK_EQ(profiles["severe"]["loss_pct"].get<double>(), 15.0);
    CHECK_EQ(profiles["extreme"]["bandwidth_kbps"].get<int>(), 250);
}

TEST(NetemCountersJsonShape) {
    netgw::Counters c;
    c.in_packets = 3;
    c.out_bytes = 99;
    netgw::ojson j = c.to_json();
    CHECK_EQ(j["in_packets"].get<uint64_t>(), static_cast<uint64_t>(3));
    CHECK_EQ(j["out_bytes"].get<uint64_t>(), static_cast<uint64_t>(99));
    CHECK(j.contains("in_drops"));
    CHECK(j.contains("out_packets"));
    CHECK(j.contains("out_drops"));
}
