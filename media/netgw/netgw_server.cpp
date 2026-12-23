#include "netgw/netgw_server.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <random>
#include <sstream>

#include "common/media_log.h"
#include "common/media_time.h"

namespace netgw {

using media::format_wall_time;
using media::now_ms;
using media::now_us;

namespace {

constexpr size_t kRecvBufSize = 65536;
constexpr int64_t kReapIntervalMs = 5000;
constexpr int kEpollBatch = 128;

struct Addr {
    std::string host;
    int port = 0;
};

Addr parse_addr(const std::string& s, const std::string& def_host, int def_port) {
    size_t pos = s.rfind(':');
    if (pos == std::string::npos) {
        return Addr{def_host, def_port};
    }
    Addr a;
    a.host = s.substr(0, pos);
    if (a.host.empty()) {
        a.host = "0.0.0.0";
    }
    a.port = std::atoi(s.c_str() + pos + 1);
    if (a.port <= 0) {
        a.port = def_port;
    }
    return a;
}

std::string env_str(const char* key, const std::string& def) {
    const char* v = std::getenv(key);
    return (v && *v) ? std::string(v) : def;
}

std::string safe_name(const std::string& s) {
    std::string out;
    bool last_dash = false;
    for (char c : s) {
        bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                  c == '_' || c == '.' || c == '-';
        if (ok) {
            out.push_back(c);
            last_dash = false;
        } else if (!last_dash) {
            out.push_back('-');
            last_dash = true;
        }
    }
    if (out.size() > 80) {
        out.resize(80);
    }
    if (out.empty()) {
        out = format_wall_time("%Y%m%d-%H%M%S");
    }
    return out;
}

double round1(double v) { return std::round(v * 10.0) / 10.0; }

double uniform01(std::mt19937_64* rng) {
    return std::uniform_real_distribution<double>(0.0, 1.0)(*rng);
}

void set_buffer_size(int fd) {
    // 尽量加大内核队列，避免用户态限速还没生效就被内核丢包，污染对照数据。
    int size = 1 << 20;
    setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &size, sizeof(size));
    setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &size, sizeof(size));
}

}  // namespace

struct GatewayFlow {
    ClientKey key;
    sockaddr_in client{};
    int up_fd = -1;
    int64_t created_ms = 0;
    int64_t last_seen_ms = 0;
    Counters counters;
    TokenBucket bucket_in;
    TokenBucket bucket_out;
    std::mt19937_64 rng;
    std::string client_str;
    bool closed = false;
};

GatewayOptions options_from_env() {
    GatewayOptions opt;

    Addr listen = parse_addr(env_str("NETEM_LISTEN", "0.0.0.0:19000"), "0.0.0.0", 19000);
    opt.listen_host = listen.host;
    opt.listen_port = listen.port;

    Addr upstream = parse_addr(env_str("NETEM_UPSTREAM", "127.0.0.1:18000"), "127.0.0.1", 18000);
    opt.upstream_host = upstream.host;
    opt.upstream_port = upstream.port;

    Addr http = parse_addr(env_str("NETEM_HTTP", "0.0.0.0:19900"), "0.0.0.0", 19900);
    opt.http_host = http.host;
    opt.http_port = http.port;

    opt.results_dir = env_str("NETEM_RESULTS", "tests/results");

    const char* max_flows = std::getenv("NETEM_MAX_FLOWS");
    if (max_flows && *max_flows) {
        opt.max_flows = std::max(1, std::atoi(max_flows));
    }
    const char* idle = std::getenv("NETEM_IDLE_TIMEOUT");
    if (idle && *idle) {
        opt.idle_timeout_sec = std::max(5, std::atoi(idle));
    }
    return opt;
}

Gateway::Gateway() = default;

Gateway::~Gateway() {
    for (auto& kv : flow_by_fd_) {
        if (kv.first >= 0) {
            ::close(kv.first);
        }
    }
    flow_by_fd_.clear();
    flows_.clear();
    if (udp_fd_ >= 0) {
        ::close(udp_fd_);
    }
    if (epfd_ >= 0) {
        ::close(epfd_);
    }
}

bool Gateway::start(const GatewayOptions& opt, std::string* err) {
    opt_ = opt;
    started_us_ = now_us();
    last_reap_ms_ = now_ms();

    epfd_ = ::epoll_create1(EPOLL_CLOEXEC);
    if (epfd_ < 0) {
        if (err) *err = std::string("epoll_create1: ") + std::strerror(errno);
        return false;
    }

    udp_fd_ = ::socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (udp_fd_ < 0) {
        if (err) *err = std::string("socket: ") + std::strerror(errno);
        return false;
    }
    set_buffer_size(udp_fd_);

    sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(opt_.listen_port));
    if (opt_.listen_host.empty() || opt_.listen_host == "0.0.0.0") {
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    } else if (::inet_pton(AF_INET, opt_.listen_host.c_str(), &addr.sin_addr) != 1) {
        if (err) *err = "invalid listen host: " + opt_.listen_host;
        return false;
    }
    if (::bind(udp_fd_, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
        if (err) {
            *err = "bind " + opt_.listen_host + ":" + std::to_string(opt_.listen_port) + ": " +
                   std::strerror(errno);
        }
        return false;
    }

    memset(&upstream_addr_, 0, sizeof(upstream_addr_));
    upstream_addr_.sin_family = AF_INET;
    upstream_addr_.sin_port = htons(static_cast<uint16_t>(opt_.upstream_port));
    if (::inet_pton(AF_INET, opt_.upstream_host.c_str(), &upstream_addr_.sin_addr) != 1) {
        if (err) *err = "invalid upstream host: " + opt_.upstream_host;
        return false;
    }

    epoll_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.events = EPOLLIN;
    ev.data.fd = udp_fd_;
    epoll_ctl(epfd_, EPOLL_CTL_ADD, udp_fd_, &ev);

    http_.attach_epoll(epfd_);
    if (!http_.listen_on(opt_.http_host, opt_.http_port, err)) {
        return false;
    }
    http_.set_handler([this](const media::HttpRequest& req) { return handle_http(req); });

    MLOG_INFO("udp %s:%d -> %s:%d", opt_.listen_host.c_str(), opt_.listen_port,
              opt_.upstream_host.c_str(), opt_.upstream_port);
    MLOG_INFO("http control http://%s:%d", opt_.http_host.c_str(), opt_.http_port);
    MLOG_INFO("results %s", opt_.results_dir.c_str());
    return true;
}

int Gateway::run() {
    if (epfd_ < 0 || udp_fd_ < 0) {
        MLOG_ERROR("gateway not started");
        return 1;
    }

    // 用 signalfd 接入 epoll，避免信号处理函数里做不安全操作。
    sigset_t mask;
    sigemptyset(&mask);
    sigaddset(&mask, SIGINT);
    sigaddset(&mask, SIGTERM);
    pthread_sigmask(SIG_BLOCK, &mask, nullptr);

    int signal_fd = ::signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
    if (signal_fd >= 0) {
        epoll_event ev;
        memset(&ev, 0, sizeof(ev));
        ev.events = EPOLLIN;
        ev.data.fd = signal_fd;
        epoll_ctl(epfd_, EPOLL_CTL_ADD, signal_fd, &ev);
    }

    running_ = true;
    epoll_event events[kEpollBatch];

    while (running_) {
        int timeout_ms = 200;
        if (!queue_.empty()) {
            int64_t diff_ms = (queue_.top().due_us - now_us()) / 1000;
            if (diff_ms < 0) {
                timeout_ms = 0;
            } else if (diff_ms < timeout_ms) {
                timeout_ms = static_cast<int>(diff_ms);
            }
        }

        int n = ::epoll_wait(epfd_, events, kEpollBatch, timeout_ms);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            MLOG_ERROR("epoll_wait: %s", std::strerror(errno));
            break;
        }

        for (int i = 0; i < n; ++i) {
            int fd = events[i].data.fd;
            if (fd == udp_fd_) {
                on_udp_readable();
            } else if (fd == http_.listen_fd()) {
                http_.on_accept();
            } else if (fd == signal_fd) {
                struct signalfd_siginfo si;
                while (::read(signal_fd, &si, sizeof(si)) == sizeof(si)) {
                }
                running_ = false;
            } else if (http_.owns(fd)) {
                http_.on_event(fd, events[i].events);
            } else {
                on_upstream_readable(fd);
            }
        }

        dispatch_due(now_us());
        int64_t now_ms_val = now_ms();
        http_.poll_timeouts(now_ms_val);
        if (now_ms_val - last_reap_ms_ >= kReapIntervalMs) {
            reap(now_ms_val);
        }
    }

    if (signal_fd >= 0) {
        ::close(signal_fd);
    }
    MLOG_INFO("bye");
    return 0;
}

std::shared_ptr<GatewayFlow> Gateway::ensure_flow(const sockaddr_in& peer) {
    ClientKey key;
    key.ip = peer.sin_addr.s_addr;
    key.port = peer.sin_port;

    auto it = flows_.find(key);
    if (it != flows_.end()) {
        return it->second;
    }
    if (static_cast<int>(flows_.size()) >= opt_.max_flows) {
        return nullptr;
    }

    int fd = ::socket(AF_INET, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        return nullptr;
    }
    set_buffer_size(fd);
    if (::connect(fd, reinterpret_cast<const sockaddr*>(&upstream_addr_), sizeof(upstream_addr_)) <
        0) {
        ::close(fd);
        return nullptr;
    }

    auto f = std::make_shared<GatewayFlow>();
    f->key = key;
    f->client = peer;
    f->up_fd = fd;
    f->created_ms = now_ms();
    f->last_seen_ms = f->created_ms;
    f->bucket_in.reset(profile_.bandwidth_kbps);
    f->bucket_out.reset(profile_.bandwidth_kbps);

    char ip[INET_ADDRSTRLEN] = {0};
    ::inet_ntop(AF_INET, &peer.sin_addr, ip, sizeof(ip));
    f->client_str = std::string(ip) + ":" + std::to_string(ntohs(peer.sin_port));

    uint64_t seed = static_cast<uint64_t>(std::random_device{}()) ^
                    (static_cast<uint64_t>(key.ip) << 32) ^ key.port;
    f->rng.seed(seed);

    epoll_event ev;
    memset(&ev, 0, sizeof(ev));
    ev.events = EPOLLIN;
    ev.data.fd = fd;
    if (epoll_ctl(epfd_, EPOLL_CTL_ADD, fd, &ev) < 0) {
        ::close(fd);
        return nullptr;
    }

    flow_by_fd_[fd] = f;
    flows_[key] = f;
    MLOG_DEBUG("flow opened client=%s flows=%zu", f->client_str.c_str(), flows_.size());
    return f;
}

void Gateway::close_flow(const std::shared_ptr<GatewayFlow>& f) {
    if (!f || f->closed) {
        return;
    }
    f->closed = true;
    if (f->up_fd >= 0) {
        epoll_ctl(epfd_, EPOLL_CTL_DEL, f->up_fd, nullptr);
        ::close(f->up_fd);
        flow_by_fd_.erase(f->up_fd);
        f->up_fd = -1;
    }
    flows_.erase(f->key);
    MLOG_DEBUG("flow closed client=%s flows=%zu", f->client_str.c_str(), flows_.size());
}

void Gateway::on_udp_readable() {
    uint8_t buf[kRecvBufSize];
    while (true) {
        sockaddr_in peer;
        socklen_t len = sizeof(peer);
        ssize_t n = ::recvfrom(udp_fd_, buf, sizeof(buf), 0, reinterpret_cast<sockaddr*>(&peer), &len);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return;
            }
            if (errno == EINTR) {
                continue;
            }
            return;
        }
        stats_.in_packets += 1;
        stats_.in_bytes += static_cast<uint64_t>(n);

        auto f = ensure_flow(peer);
        if (!f) {
            stats_.in_drops += 1;
            continue;
        }
        forward_client_to_upstream(f, buf, static_cast<size_t>(n));
    }
}

void Gateway::on_upstream_readable(int fd) {
    auto it = flow_by_fd_.find(fd);
    if (it == flow_by_fd_.end()) {
        epoll_ctl(epfd_, EPOLL_CTL_DEL, fd, nullptr);
        return;
    }
    auto f = it->second;

    uint8_t buf[kRecvBufSize];
    while (true) {
        ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
        if (n < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return;
            }
            if (errno == EINTR) {
                continue;
            }
            close_flow(f);
            return;
        }
        if (n == 0) {
            continue;  // UDP 不会返回 0 长度以外的 EOF
        }
        forward_upstream_to_client(f, buf, static_cast<size_t>(n));
    }
}

void Gateway::forward_client_to_upstream(const std::shared_ptr<GatewayFlow>& f, const uint8_t* data,
                                         size_t len) {
    int64_t now = now_us();
    f->counters.in_packets += 1;
    f->counters.in_bytes += len;
    f->last_seen_ms = now / 1000;

    ApplyResult r = apply_profile(profile_, len, now, uniform01(&f->rng), uniform01(&f->rng),
                                  uniform01(&f->rng), uniform01(&f->rng));
    if (!r.pass || !f->bucket_in.allow(len, now)) {
        f->counters.in_drops += 1;
        stats_.in_drops += 1;
        return;
    }

    std::vector<uint8_t> payload(data, data + len);
    schedule(f, true, payload, r.delay_sec);
    if (r.duplicate) {
        schedule(f, true, std::move(payload), r.delay_sec + 0.001);
    }
}

void Gateway::forward_upstream_to_client(const std::shared_ptr<GatewayFlow>& f, const uint8_t* data,
                                         size_t len) {
    int64_t now = now_us();
    f->counters.out_packets += 1;
    f->counters.out_bytes += len;
    f->last_seen_ms = now / 1000;
    stats_.out_packets += 1;
    stats_.out_bytes += len;

    ApplyResult r = apply_profile(profile_, len, now, uniform01(&f->rng), uniform01(&f->rng),
                                  uniform01(&f->rng), uniform01(&f->rng));
    if (!r.pass || !f->bucket_out.allow(len, now)) {
        f->counters.out_drops += 1;
        stats_.out_drops += 1;
        return;
    }

    std::vector<uint8_t> payload(data, data + len);
    schedule(f, false, payload, r.delay_sec);
    if (r.duplicate) {
        schedule(f, false, std::move(payload), r.delay_sec + 0.001);
    }
}

void Gateway::schedule(const std::shared_ptr<GatewayFlow>& f, bool to_upstream,
                       std::vector<uint8_t> data, double delay_sec) {
    if (delay_sec <= 0.0) {
        send_now(f, to_upstream, data);
        return;
    }
    Scheduled s;
    s.due_us = now_us() + static_cast<int64_t>(delay_sec * 1e6);
    s.seq = schedule_seq_++;
    s.to_upstream = to_upstream;
    s.flow = f;
    s.data = std::move(data);
    queue_.push(std::move(s));
}

void Gateway::send_now(const std::shared_ptr<GatewayFlow>& f, bool to_upstream,
                       const std::vector<uint8_t>& data) {
    if (!f || f->closed) {
        return;
    }
    if (to_upstream) {
        if (f->up_fd < 0) {
            f->counters.in_drops += 1;
            stats_.in_drops += 1;
            return;
        }
        ssize_t n = ::send(f->up_fd, data.data(), data.size(), MSG_NOSIGNAL);
        if (n < 0) {
            f->counters.in_drops += 1;
            stats_.in_drops += 1;
        }
        return;
    }
    ssize_t n = ::sendto(udp_fd_, data.data(), data.size(), MSG_NOSIGNAL,
                         reinterpret_cast<const sockaddr*>(&f->client), sizeof(f->client));
    if (n < 0) {
        f->counters.out_drops += 1;
        stats_.out_drops += 1;
    }
}

void Gateway::dispatch_due(int64_t now_us_val) {
    while (!queue_.empty() && queue_.top().due_us <= now_us_val) {
        Scheduled s = queue_.top();
        queue_.pop();
        send_now(s.flow, s.to_upstream, s.data);
    }
}

void Gateway::reap(int64_t now_ms_val) {
    last_reap_ms_ = now_ms_val;
    std::vector<std::shared_ptr<GatewayFlow>> expired;
    for (auto& kv : flows_) {
        if (now_ms_val - kv.second->last_seen_ms > opt_.idle_timeout_sec * 1000LL) {
            expired.push_back(kv.second);
        }
    }
    for (auto& f : expired) {
        close_flow(f);
    }
}

void Gateway::set_profile(const ProfileData& p) {
    profile_ = p;
    for (auto& kv : flows_) {
        kv.second->bucket_in.reset(p.bandwidth_kbps);
        kv.second->bucket_out.reset(p.bandwidth_kbps);
    }
    MLOG_INFO("profile => %s", profile_to_json(profile_).dump().c_str());
}

void Gateway::reset_stats() {
    stats_ = Counters{};
    for (auto& kv : flows_) {
        kv.second->counters = Counters{};
    }
}

ojson Gateway::state_json() {
    ojson j;
    j["ok"] = true;
    j["listen"] = opt_.listen_host + ":" + std::to_string(opt_.listen_port);
    j["upstream"] = opt_.upstream_host + ":" + std::to_string(opt_.upstream_port);
    j["uptime_s"] = round1(static_cast<double>(now_us() - started_us_) / 1e6);
    j["profile"] = profile_to_json(profile_);
    j["profiles"] = builtin_profiles_json();

    std::vector<const GatewayFlow*> sorted;
    sorted.reserve(flows_.size());
    for (auto& kv : flows_) {
        sorted.push_back(kv.second.get());
    }
    std::sort(sorted.begin(), sorted.end(), [](const GatewayFlow* a, const GatewayFlow* b) {
        return a->client_str < b->client_str;
    });

    int64_t now_ms_val = now_ms();
    ojson flows = ojson::array();
    for (const GatewayFlow* f : sorted) {
        ojson item;
        item["client"] = f->client_str;
        item["age_s"] = round1(static_cast<double>(now_ms_val - f->created_ms) / 1000.0);
        item["idle_s"] = round1(static_cast<double>(now_ms_val - f->last_seen_ms) / 1000.0);
        ojson counters = f->counters.to_json();
        for (auto it = counters.begin(); it != counters.end(); ++it) {
            item[it.key()] = it.value();
        }
        flows.push_back(item);
    }
    j["flows"] = flows;

    ojson totals = stats_.to_json();
    totals["flows"] = static_cast<uint64_t>(flows_.size());
    j["totals"] = totals;
    j["queued_packets"] = static_cast<uint64_t>(queue_.size());
    return j;
}

media::HttpResponse Gateway::state_response() {
    return media::HttpResponse::json(200, state_json().dump());
}

media::HttpResponse Gateway::handle_report(const nlohmann::json& body) {
    if (!body.is_object()) {
        return media::HttpResponse::json(400, "{\"ok\":false,\"error\":\"report must be object\"}");
    }

    nlohmann::json saved = body;
    std::string run_id = safe_name(saved.value("run_id", std::string()));
    saved["saved_at"] = format_wall_time();
    saved["netem_state"] = state_json();

    std::error_code ec;
    std::filesystem::create_directories(opt_.results_dir, ec);

    std::string file = opt_.results_dir + "/weaknet-" + run_id + ".json";
    std::string latest = opt_.results_dir + "/latest.json";
    const std::string raw = saved.dump(2) + "\n";

    {
        std::ofstream out(file, std::ios::binary | std::ios::trunc);
        if (!out) {
            return media::HttpResponse::json(
                500, "{\"ok\":false,\"error\":\"cannot write report file\"}");
        }
        out.write(raw.data(), static_cast<std::streamsize>(raw.size()));
        if (!out) {
            return media::HttpResponse::json(500, "{\"ok\":false,\"error\":\"write failed\"}");
        }
    }
    {
        std::ofstream out(latest, std::ios::binary | std::ios::trunc);
        if (out) {
            out.write(raw.data(), static_cast<std::streamsize>(raw.size()));
        }
    }

    ojson resp;
    resp["ok"] = true;
    resp["file"] = file;
    return media::HttpResponse::json(200, resp.dump());
}

media::HttpResponse Gateway::handle_http(const media::HttpRequest& req) {
    try {
        if (req.method == "GET" && (req.path == "/api/state" || req.path == "/api/health")) {
            return state_response();
        }
        if (req.method == "POST" && req.path == "/api/profile") {
            nlohmann::json body =
                nlohmann::json::parse(req.body.empty() ? std::string("{}") : req.body);
            set_profile(profile_from_request(body));
            return state_response();
        }
        if (req.method == "POST" && req.path == "/api/reset") {
            set_profile(ProfileData{});
            reset_stats();
            return state_response();
        }
        if (req.method == "POST" && req.path == "/api/report") {
            nlohmann::json body =
                nlohmann::json::parse(req.body.empty() ? std::string("{}") : req.body);
            return handle_report(body);
        }
        if (req.method == "GET" && req.path == "/api/results/latest") {
            std::ifstream in(opt_.results_dir + "/latest.json", std::ios::binary);
            if (!in) {
                return media::HttpResponse::json(404, "{\"ok\":false,\"error\":\"no report\"}");
            }
            std::ostringstream ss;
            ss << in.rdbuf();
            return media::HttpResponse::json(200, ss.str());
        }
        return media::HttpResponse::json(404, "{\"ok\":false,\"error\":\"not found\"}");
    } catch (const std::exception& e) {
        ojson err;
        err["ok"] = false;
        err["error"] = e.what();
        return media::HttpResponse::json(500, err.dump());
    }
}

}  // namespace netgw
