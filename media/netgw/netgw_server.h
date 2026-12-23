#ifndef NETGW_NETGW_SERVER_H
#define NETGW_NETGW_SERVER_H

#include <netinet/in.h>

#include <cstdint>
#include <memory>
#include <queue>
#include <string>
#include <unordered_map>
#include <vector>

#include "common/media_http.h"
#include "netgw/netem.h"

namespace netgw {

struct GatewayOptions {
    std::string listen_host = "0.0.0.0";
    int listen_port = 19000;
    std::string upstream_host = "127.0.0.1";
    int upstream_port = 18000;
    std::string http_host = "0.0.0.0";
    int http_port = 19900;
    std::string results_dir = "tests/results";
    int max_flows = 512;
    int idle_timeout_sec = 60;
};

// 从环境变量读取配置，变量名与 Python 版保持一致。
GatewayOptions options_from_env();

struct ClientKey {
    uint32_t ip = 0;
    uint16_t port = 0;

    bool operator==(const ClientKey& o) const { return ip == o.ip && port == o.port; }
};

struct ClientKeyHash {
    size_t operator()(const ClientKey& k) const {
        return (static_cast<size_t>(k.ip) << 16) ^ static_cast<size_t>(k.port);
    }
};

struct GatewayFlow;  // 定义在 netgw_server.cpp

struct Scheduled {
    int64_t due_us = 0;
    uint64_t seq = 0;
    bool to_upstream = true;
    std::shared_ptr<GatewayFlow> flow;  // 保持 Flow 生命周期，出队时检查 closed
    std::vector<uint8_t> data;
};

// 单线程 epoll 网关：一个客户端地址对应一条 Flow（一个上游 UDP socket），
// 两个方向都可注入延迟/抖动/丢包/乱序/重复/令牌桶限速。
class Gateway {
public:
    Gateway();
    ~Gateway();
    Gateway(const Gateway&) = delete;
    Gateway& operator=(const Gateway&) = delete;

    bool start(const GatewayOptions& opt, std::string* err);
    int run();
    void stop() { running_ = false; }

    // HTTP 控制面入口（单测可直接调用，不需要起网络）。
    media::HttpResponse handle_http(const media::HttpRequest& req);
    ojson state_json();

    void set_profile(const ProfileData& p);
    const ProfileData& profile() const { return profile_; }
    void reset_stats();
    size_t flow_count() const { return flows_.size(); }

private:
    void on_udp_readable();
    void on_upstream_readable(int fd);
    std::shared_ptr<GatewayFlow> ensure_flow(const sockaddr_in& peer);
    void close_flow(const std::shared_ptr<GatewayFlow>& f);
    void forward_client_to_upstream(const std::shared_ptr<GatewayFlow>& f, const uint8_t* data,
                                    size_t len);
    void forward_upstream_to_client(const std::shared_ptr<GatewayFlow>& f, const uint8_t* data,
                                    size_t len);
    void schedule(const std::shared_ptr<GatewayFlow>& f, bool to_upstream, std::vector<uint8_t> data,
                  double delay_sec);
    void send_now(const std::shared_ptr<GatewayFlow>& f, bool to_upstream,
                  const std::vector<uint8_t>& data);
    void dispatch_due(int64_t now_us);
    void reap(int64_t now_ms);
    media::HttpResponse handle_report(const nlohmann::json& body);
    media::HttpResponse state_response();

    GatewayOptions opt_;
    ProfileData profile_;
    Counters stats_;
    int64_t started_us_ = 0;
    int64_t last_reap_ms_ = 0;
    bool running_ = false;
    int epfd_ = -1;
    int udp_fd_ = -1;
    sockaddr_in upstream_addr_{};
    media::HttpServer http_;
    std::unordered_map<ClientKey, std::shared_ptr<GatewayFlow>, ClientKeyHash> flows_;
    std::unordered_map<int, std::shared_ptr<GatewayFlow>> flow_by_fd_;

    struct ScheduledCmp {
        bool operator()(const Scheduled& a, const Scheduled& b) const {
            if (a.due_us != b.due_us) {
                return a.due_us > b.due_us;
            }
            return a.seq > b.seq;
        }
    };
    std::priority_queue<Scheduled, std::vector<Scheduled>, ScheduledCmp> queue_;
    uint64_t schedule_seq_ = 0;
};

}  // namespace netgw

#endif  // NETGW_NETGW_SERVER_H
