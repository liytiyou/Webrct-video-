#include <string>

#include "nlohmann/json.hpp"
#include "tests/test_util.h"
#include "transcoder/tc_config.h"

using transcoder::EngineConfig;
using transcoder::ServiceConfig;

TEST(TranscoderDefaultEngines) {
    ServiceConfig cfg = transcoder::default_config();
    CHECK_EQ(cfg.engines.size(), static_cast<size_t>(2));
    CHECK_EQ(cfg.engines[0].name, std::string("sd"));
    CHECK_EQ(cfg.engines[0].width, 640);
    CHECK_EQ(cfg.engines[0].height, 360);
    CHECK_EQ(cfg.engines[0].vbitrate_kbps, 700);
    CHECK_EQ(cfg.engines[0].fps, 24);
    CHECK_EQ(cfg.engines[1].name, std::string("ld"));
    CHECK_EQ(cfg.engines[1].width, 320);
    CHECK_EQ(cfg.engines[1].height, 180);
    CHECK_EQ(cfg.engines[1].vbitrate_kbps, 300);
    CHECK_EQ(cfg.engines[1].fps, 15);
}

TEST(TranscoderParseEngineClamp) {
    nlohmann::json j = {
        {"name", "sd2"}, {"width", 1280}, {"height", 720}, {"vbitrate_kbps", 999999},
        {"fps", 0},      {"vprofile", "high"},
    };
    EngineConfig e;
    std::string err;
    CHECK(transcoder::parse_engine(j, &e, &err));
    CHECK_EQ(e.name, std::string("sd2"));
    CHECK_EQ(e.vbitrate_kbps, 100000);
    CHECK_EQ(e.fps, 1);
    CHECK_EQ(e.vprofile, std::string("high"));
}

TEST(TranscoderParseEngineRejectsOddSize) {
    nlohmann::json j = {{"name", "x"}, {"width", 641}, {"height", 360}};
    EngineConfig e;
    std::string err;
    CHECK(!transcoder::parse_engine(j, &e, &err));
    CHECK(!err.empty());
}

TEST(TranscoderParseEngineRejectsBadProfile) {
    nlohmann::json j = {{"name", "x"}, {"vprofile", "ultra"}};
    EngineConfig e;
    std::string err;
    CHECK(!transcoder::parse_engine(j, &e, &err));
}

TEST(TranscoderParseEnginesCsv) {
    std::vector<EngineConfig> out;
    std::string err;
    CHECK(transcoder::parse_engines_csv("sd, ld", &out, &err));
    CHECK_EQ(out.size(), static_cast<size_t>(2));
    CHECK_EQ(out[1].name, std::string("ld"));

    CHECK(!transcoder::parse_engines_csv("sd,4k", &out, &err));
    CHECK(!transcoder::parse_engines_csv(" ", &out, &err));
}

TEST(TranscoderUrls) {
    ServiceConfig cfg = transcoder::default_config();
    CHECK_EQ(transcoder::input_url(cfg, "pub-1"),
             std::string("rtmp://127.0.0.1:11935/rtc-netlab/pub-1"));
    CHECK_EQ(transcoder::output_url(cfg, "pub-1", "sd"),
             std::string("rtmp://127.0.0.1:11935/rtc-netlab/pub-1_sd"));
    CHECK_EQ(transcoder::output_stream_name("pub-1", "ld"), std::string("pub-1_ld"));
}

TEST(TranscoderPickStreams) {
    nlohmann::json api = {
        {"code", 0},
        {"streams",
         nlohmann::json::array({
             {{"name", "pub-a"}, {"app", "rtc-netlab"}, {"publish", {{"active", true}}}},
             {{"name", "pub-b"}, {"app", "rtc-netlab"}, {"publish", {{"active", false}}}},
             {{"name", "pub-c"}, {"app", "other"}, {"publish", {{"active", true}}}},
             {{"name", "demo"}, {"app", "rtc-netlab"}, {"publish", {{"active", true}}}},
         })},
    };
    std::vector<std::string> picked = transcoder::pick_streams(api, "rtc-netlab", "pub-");
    CHECK_EQ(picked.size(), static_cast<size_t>(1));
    CHECK_EQ(picked[0], std::string("pub-a"));

    std::vector<std::string> all = transcoder::pick_streams(api, "rtc-netlab", "");
    CHECK_EQ(all.size(), static_cast<size_t>(2));
}

TEST(TranscoderEngineJson) {
    ServiceConfig cfg = transcoder::default_config();
    nlohmann::json arr = transcoder::engines_to_json(cfg.engines);
    CHECK_EQ(arr.size(), static_cast<size_t>(2));
    CHECK_EQ(arr[0]["name"].get<std::string>(), std::string("sd"));
    CHECK_EQ(arr[0]["vbitrate_kbps"].get<int>(), 700);
}
