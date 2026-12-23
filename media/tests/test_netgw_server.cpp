#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>

#include "common/media_http.h"
#include "nlohmann/json.hpp"
#include "netgw/netgw_server.h"
#include "tests/test_util.h"

namespace {

media::HttpRequest make_request(const std::string& method, const std::string& path,
                                const std::string& body = "") {
    media::HttpRequest req;
    req.method = method;
    req.path = path;
    req.body = body;
    return req;
}

std::string temp_dir(const std::string& name) {
    std::filesystem::path p =
        std::filesystem::temp_directory_path() / ("netgw-utest-" + name);
    std::error_code ec;
    std::filesystem::remove_all(p, ec);
    std::filesystem::create_directories(p, ec);
    return p.string();
}

}  // namespace

TEST(NetgwStateJsonShape) {
    netgw::Gateway gw;
    netgw::GatewayOptions opt;
    opt.listen_port = 0;
    opt.http_port = 0;
    std::string err;
    CHECK(gw.start(opt, &err));

    media::HttpResponse resp = gw.handle_http(make_request("GET", "/api/state"));
    CHECK_EQ(resp.status, 200);
    nlohmann::json j = nlohmann::json::parse(resp.body);
    CHECK_EQ(j["ok"].get<bool>(), true);
    CHECK_EQ(j["profile"]["name"].get<std::string>(), std::string("baseline"));
    CHECK(j["profiles"].contains("severe"));
    CHECK(j["flows"].is_array());
    CHECK_EQ(j["flows"].size(), static_cast<size_t>(0));
    CHECK_EQ(j["totals"]["flows"].get<int>(), 0);
    CHECK(j.contains("listen"));
    CHECK(j.contains("upstream"));
    CHECK(j.contains("uptime_s"));
}

TEST(NetgwProfileApi) {
    netgw::Gateway gw;
    netgw::GatewayOptions opt;
    opt.listen_port = 0;
    opt.http_port = 0;
    std::string err;
    CHECK(gw.start(opt, &err));

    media::HttpResponse preset = gw.handle_http(
        make_request("POST", "/api/profile", "{\"name\":\"severe\"}"));
    CHECK_EQ(preset.status, 200);
    CHECK_EQ(gw.profile().name, std::string("severe"));
    CHECK_EQ(gw.profile().delay_ms, 200);
    CHECK_EQ(gw.profile().loss_pct, 15.0);
    CHECK_EQ(gw.profile().bandwidth_kbps, 500);

    media::HttpResponse custom = gw.handle_http(
        make_request("POST", "/api/profile",
                     "{\"delay_ms\":10,\"jitter_ms\":5,\"loss_pct\":2.5,"
                     "\"bandwidth_kbps\":800,\"reorder_pct\":10,\"dup_pct\":1}"));
    CHECK_EQ(custom.status, 200);
    CHECK_EQ(gw.profile().delay_ms, 10);
    CHECK_EQ(gw.profile().jitter_ms, 5);
    CHECK_EQ(gw.profile().loss_pct, 2.5);
    CHECK_EQ(gw.profile().reorder_pct, 10.0);
    CHECK_EQ(gw.profile().dup_pct, 1.0);

    media::HttpResponse reset = gw.handle_http(make_request("POST", "/api/reset"));
    CHECK_EQ(reset.status, 200);
    CHECK_EQ(gw.profile().delay_ms, 0);
    CHECK_EQ(gw.profile().name, std::string("baseline"));
}

TEST(NetgwHttpErrors) {
    netgw::Gateway gw;
    netgw::GatewayOptions opt;
    opt.listen_port = 0;
    opt.http_port = 0;
    std::string err;
    CHECK(gw.start(opt, &err));

    CHECK_EQ(gw.handle_http(make_request("GET", "/api/nope")).status, 404);
    // 非法 JSON：返回 500 并带 error，而不是让进程退出。
    media::HttpResponse bad = gw.handle_http(make_request("POST", "/api/profile", "{bad"));
    CHECK_EQ(bad.status, 500);
    nlohmann::json j = nlohmann::json::parse(bad.body);
    CHECK_EQ(j["ok"].get<bool>(), false);
    CHECK(gw.handle_http(make_request("GET", "/api/health")).status == 200);
}

TEST(NetgwReportWrite) {
    netgw::Gateway gw;
    netgw::GatewayOptions opt;
    opt.listen_port = 0;
    opt.http_port = 0;
    opt.results_dir = temp_dir("report");
    std::string err;
    CHECK(gw.start(opt, &err));

    std::string body =
        "{\"run_id\":\"unit/../case\",\"ok\":true,\"phases\":[{\"name\":\"baseline\"}]}";
    media::HttpResponse resp = gw.handle_http(make_request("POST", "/api/report", body));
    CHECK_EQ(resp.status, 200);
    nlohmann::json r = nlohmann::json::parse(resp.body);
    CHECK_EQ(r["ok"].get<bool>(), true);

    const std::string expect = opt.results_dir + "/weaknet-unit-..-case.json";
    CHECK(std::filesystem::exists(expect));

    std::ifstream in(expect);
    std::stringstream ss;
    ss << in.rdbuf();
    nlohmann::json saved = nlohmann::json::parse(ss.str());
    CHECK(saved.contains("saved_at"));
    CHECK(saved.contains("netem_state"));
    CHECK_EQ(saved["phases"][0]["name"].get<std::string>(), std::string("baseline"));

    media::HttpResponse latest = gw.handle_http(make_request("GET", "/api/results/latest"));
    CHECK_EQ(latest.status, 200);
    CHECK(latest.body.find("netem_state") != std::string::npos);

    std::error_code ec;
    std::filesystem::remove_all(opt.results_dir, ec);
}

TEST(NetgwReportMissingLatest) {
    netgw::Gateway gw;
    netgw::GatewayOptions opt;
    opt.listen_port = 0;
    opt.http_port = 0;
    opt.results_dir = temp_dir("empty");
    std::string err;
    CHECK(gw.start(opt, &err));
    CHECK_EQ(gw.handle_http(make_request("GET", "/api/results/latest")).status, 404);
    std::error_code ec;
    std::filesystem::remove_all(opt.results_dir, ec);
}
