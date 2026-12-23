#include "transcoder/tc_config.h"

#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <sstream>

namespace transcoder {
namespace {

std::string env_str(const char* key, const std::string& def) {
    const char* v = std::getenv(key);
    return (v && *v) ? std::string(v) : def;
}

int env_int(const char* key, int def) {
    const char* v = std::getenv(key);
    if (!v || !*v) {
        return def;
    }
    return std::atoi(v);
}

int clamp_int(int v, int lo, int hi) { return std::max(lo, std::min(hi, v)); }

bool split_addr(const std::string& addr, std::string* host, int* port, int def_port) {
    size_t pos = addr.rfind(':');
    if (pos == std::string::npos) {
        return false;
    }
    *host = addr.substr(0, pos);
    if (host->empty()) {
        *host = "0.0.0.0";
    }
    *port = std::atoi(addr.c_str() + pos + 1);
    if (*port <= 0) {
        *port = def_port;
    }
    return true;
}

EngineConfig engine_sd() {
    EngineConfig e;
    e.name = "sd";
    e.width = 640;
    e.height = 360;
    e.vbitrate_kbps = 700;
    e.fps = 24;
    e.vthreads = 1;
    e.abitrate_kbps = 64;
    return e;
}

EngineConfig engine_ld() {
    EngineConfig e;
    e.name = "ld";
    e.width = 320;
    e.height = 180;
    e.vbitrate_kbps = 300;
    e.fps = 15;
    e.vthreads = 1;
    e.abitrate_kbps = 48;
    return e;
}

}  // namespace

ServiceConfig default_config() {
    ServiceConfig c;
    c.engines = {engine_sd(), engine_ld()};
    return c;
}

ServiceConfig config_from_env() {
    ServiceConfig c = default_config();

    c.srs_api = env_str("TC_SRS_API", c.srs_api);
    c.srs_rtmp = env_str("TC_SRS_RTMP", c.srs_rtmp);
    c.app = env_str("TC_APP", c.app);
    c.prefix = env_str("TC_PREFIX", c.prefix);
    c.auto_discover = env_int("TC_AUTO", 1) != 0;
    c.scan_interval_ms = clamp_int(env_int("TC_SCAN_MS", c.scan_interval_ms), 200, 60000);
    c.restart_backoff_ms = clamp_int(env_int("TC_RESTART_BACKOFF_MS", c.restart_backoff_ms), 0, 60000);

    std::string listen = env_str("TC_HTTP", "0.0.0.0:19950");
    std::string host;
    int port = 0;
    if (split_addr(listen, &host, &port, 19950)) {
        c.http_host = host;
        c.http_port = port;
    }

    std::string engines = env_str("TC_ENGINES", "");
    if (!engines.empty()) {
        std::vector<EngineConfig> parsed;
        std::string err;
        if (parse_engines_csv(engines, &parsed, &err)) {
            c.engines = parsed;
        }
    }
    return c;
}

bool parse_engine(const nlohmann::json& j, EngineConfig* e, std::string* err) {
    if (!j.is_object()) {
        if (err) *err = "engine 必须是对象";
        return false;
    }
    EngineConfig out;
    auto name_it = j.find("name");
    if (name_it == j.end() || !name_it->is_string() || name_it->get<std::string>().empty()) {
        if (err) *err = "engine.name 必填";
        return false;
    }
    out.name = name_it->get<std::string>();
    if (out.name.size() > 16) {
        if (err) *err = "engine.name 太长";
        return false;
    }

    out.width = clamp_int(j.value("width", out.width), 16, 7680);
    out.height = clamp_int(j.value("height", out.height), 16, 4320);
    out.vbitrate_kbps = clamp_int(j.value("vbitrate_kbps", j.value("vbitrate", out.vbitrate_kbps)),
                                  16, 100000);
    out.fps = clamp_int(j.value("fps", out.fps), 1, 120);
    out.vthreads = clamp_int(j.value("vthreads", out.vthreads), 0, 64);
    out.vprofile = j.value("vprofile", out.vprofile);
    out.vpreset = j.value("vpreset", out.vpreset);
    out.tune = j.value("tune", out.tune);
    out.abitrate_kbps = clamp_int(j.value("abitrate_kbps", j.value("abitrate", out.abitrate_kbps)),
                                  8, 512);
    out.asample_rate = clamp_int(j.value("asample_rate", out.asample_rate), 8000, 96000);
    out.achannels = clamp_int(j.value("achannels", out.achannels), 1, 2);
    out.gop_sec = clamp_int(j.value("gop_sec", out.gop_sec), 1, 10);

    if (out.width % 2 != 0 || out.height % 2 != 0) {
        if (err) *err = "编码宽高必须是偶数";
        return false;
    }
    if (out.vprofile != "baseline" && out.vprofile != "main" && out.vprofile != "high") {
        if (err) *err = "vprofile 只支持 baseline/main/high";
        return false;
    }

    if (e) {
        *e = out;
    }
    return true;
}

bool builtin_engine(const std::string& name, EngineConfig* e) {
    if (name == "sd") {
        if (e) *e = engine_sd();
        return true;
    }
    if (name == "ld") {
        if (e) *e = engine_ld();
        return true;
    }
    return false;
}

bool parse_engines_csv(const std::string& csv, std::vector<EngineConfig>* out, std::string* err) {
    std::vector<EngineConfig> result;
    std::istringstream ss(csv);
    std::string item;
    while (std::getline(ss, item, ',')) {
        size_t b = item.find_first_not_of(" \t");
        size_t e = item.find_last_not_of(" \t");
        if (b == std::string::npos) {
            continue;
        }
        std::string name = item.substr(b, e - b + 1);
        EngineConfig cfg;
        if (!builtin_engine(name, &cfg)) {
            if (err) *err = "未知档位：" + name;
            return false;
        }
        result.push_back(cfg);
    }
    if (result.empty()) {
        if (err) *err = "至少需要一个档位";
        return false;
    }
    if (out) {
        *out = result;
    }
    return true;
}

nlohmann::json engine_to_json(const EngineConfig& e) {
    nlohmann::json j;
    j["name"] = e.name;
    j["width"] = e.width;
    j["height"] = e.height;
    j["vbitrate_kbps"] = e.vbitrate_kbps;
    j["fps"] = e.fps;
    j["vthreads"] = e.vthreads;
    j["vprofile"] = e.vprofile;
    j["vpreset"] = e.vpreset;
    j["tune"] = e.tune;
    j["abitrate_kbps"] = e.abitrate_kbps;
    j["asample_rate"] = e.asample_rate;
    j["achannels"] = e.achannels;
    j["gop_sec"] = e.gop_sec;
    return j;
}

nlohmann::json engines_to_json(const std::vector<EngineConfig>& engines) {
    nlohmann::json arr = nlohmann::json::array();
    for (const auto& e : engines) {
        arr.push_back(engine_to_json(e));
    }
    return arr;
}

std::string output_stream_name(const std::string& stream, const std::string& engine) {
    return stream + "_" + engine;
}

std::string input_url(const ServiceConfig& c, const std::string& stream) {
    return c.srs_rtmp + "/" + c.app + "/" + stream;
}

std::string output_url(const ServiceConfig& c, const std::string& stream, const std::string& engine) {
    return c.srs_rtmp + "/" + c.app + "/" + output_stream_name(stream, engine);
}

std::vector<std::string> pick_streams(const nlohmann::json& api, const std::string& app,
                                      const std::string& prefix) {
    std::vector<std::string> out;
    auto it = api.find("streams");
    if (it == api.end() || !it->is_array()) {
        return out;
    }
    for (const auto& s : *it) {
        if (!s.is_object()) {
            continue;
        }
        std::string name = s.value("name", std::string());
        std::string s_app = s.value("app", std::string());
        if (name.empty() || s_app != app) {
            continue;
        }
        if (!prefix.empty() && name.rfind(prefix, 0) != 0) {
            continue;
        }
        auto pub = s.find("publish");
        bool active = pub != s.end() && pub->is_object() && pub->value("active", false);
        if (!active) {
            continue;
        }
        out.push_back(name);
    }
    std::sort(out.begin(), out.end());
    return out;
}

}  // namespace transcoder
