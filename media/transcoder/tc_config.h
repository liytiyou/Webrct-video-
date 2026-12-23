#ifndef TRANSCODER_TC_CONFIG_H
#define TRANSCODER_TC_CONFIG_H

#include <string>
#include <vector>

#include "nlohmann/json.hpp"

namespace transcoder {

// 单档转码参数，默认值与 meet/conf/srs.meet.conf 的 transcode engine 对齐。
struct EngineConfig {
    std::string name;
    int width = 640;
    int height = 360;
    int vbitrate_kbps = 700;
    int fps = 24;
    int vthreads = 1;
    std::string vprofile = "main";
    std::string vpreset = "ultrafast";
    std::string tune = "zerolatency";
    int abitrate_kbps = 64;
    int asample_rate = 44100;
    int achannels = 1;
    int gop_sec = 2;
};

struct ServiceConfig {
    std::string srs_api = "http://127.0.0.1:11985";
    std::string srs_rtmp = "rtmp://127.0.0.1:11935";
    std::string http_host = "0.0.0.0";
    int http_port = 19950;
    std::string app = "rtc-netlab";
    std::string prefix = "pub-";
    bool auto_discover = true;
    int scan_interval_ms = 2000;
    int restart_backoff_ms = 5000;
    std::vector<EngineConfig> engines;
};

ServiceConfig default_config();
ServiceConfig config_from_env();

bool parse_engine(const nlohmann::json& j, EngineConfig* e, std::string* err);
bool builtin_engine(const std::string& name, EngineConfig* e);
bool parse_engines_csv(const std::string& csv, std::vector<EngineConfig>* out, std::string* err);
nlohmann::json engine_to_json(const EngineConfig& e);
nlohmann::json engines_to_json(const std::vector<EngineConfig>& engines);

std::string output_stream_name(const std::string& stream, const std::string& engine);
std::string input_url(const ServiceConfig& c, const std::string& stream);
std::string output_url(const ServiceConfig& c, const std::string& stream, const std::string& engine);

// SRS /api/v1/streams/ 响应 -> 待转码流名列表。
std::vector<std::string> pick_streams(const nlohmann::json& api, const std::string& app,
                                      const std::string& prefix);

}  // namespace transcoder

#endif  // TRANSCODER_TC_CONFIG_H
