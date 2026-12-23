#include "transcoder/tc_service.h"

#include <arpa/inet.h>
#include <netinet/in.h>
#include <pthread.h>
#include <signal.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <sstream>
#include <vector>

#include "common/media_log.h"
#include "common/media_time.h"

namespace transcoder {

using media::now_ms;

namespace {

struct ParsedUrl {
    std::string host;
    int port = 80;
    std::string path;
};

bool parse_http_url(const std::string& url, ParsedUrl* out, std::string* err) {
    const std::string prefix = "http://";
    if (url.rfind(prefix, 0) != 0) {
        if (err) *err = "只支持 http:// 地址: " + url;
        return false;
    }
    std::string rest = url.substr(prefix.size());
    size_t slash = rest.find('/');
    std::string hostport = slash == std::string::npos ? rest : rest.substr(0, slash);
    out->path = slash == std::string::npos ? "/" : rest.substr(slash);
    size_t colon = hostport.rfind(':');
    if (colon == std::string::npos) {
        out->host = hostport;
    } else {
        out->host = hostport.substr(0, colon);
        out->port = std::atoi(hostport.c_str() + colon + 1);
    }
    if (out->host.empty() || out->port <= 0) {
        if (err) *err = "地址格式错误: " + url;
        return false;
    }
    return true;
}

}  // namespace

Service::Service() = default;

Service::~Service() {
    stop_all_jobs();
    if (epfd_ >= 0) {
        ::close(epfd_);
    }
}

bool Service::start(const ServiceConfig& cfg, std::string* err) {
    cfg_ = cfg;
    started_ms_ = now_ms();
    next_scan_ms_ = started_ms_;

    epfd_ = ::epoll_create1(EPOLL_CLOEXEC);
    if (epfd_ < 0) {
        if (err) *err = std::string("epoll_create1: ") + std::strerror(errno);
        return false;
    }

    http_.attach_epoll(epfd_);
    if (!http_.listen_on(cfg_.http_host, cfg_.http_port, err)) {
        return false;
    }
    http_.set_handler([this](const media::HttpRequest& req) { return handle_http(req); });

    MLOG_INFO("http control http://%s:%d", cfg_.http_host.c_str(), http_.port());
    MLOG_INFO("srs api %s  rtmp %s", cfg_.srs_api.c_str(), cfg_.srs_rtmp.c_str());
    MLOG_INFO("app=%s prefix=%s auto=%d scan=%dms engines=%zu", cfg_.app.c_str(),
              cfg_.prefix.c_str(), cfg_.auto_discover ? 1 : 0, cfg_.scan_interval_ms,
              cfg_.engines.size());
    return true;
}

int Service::run() {
    if (epfd_ < 0) {
        return 1;
    }
    // 与 netgw 一致：SIGINT/SIGTERM 通过 signalfd 转成 epoll 事件，优雅收尾。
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
    epoll_event events[64];

    while (running_) {
        int64_t now = now_ms();
        int timeout_ms = 500;
        if (cfg_.auto_discover) {
            int64_t diff = next_scan_ms_ - now;
            if (diff < 0) {
                timeout_ms = 0;
            } else if (diff < timeout_ms) {
                timeout_ms = static_cast<int>(diff);
            }
        }

        int n = ::epoll_wait(epfd_, events, 64, timeout_ms);
        for (int i = 0; i < n; ++i) {
            int fd = events[i].data.fd;
            if (fd == http_.listen_fd()) {
                http_.on_accept();
            } else if (fd == signal_fd) {
                struct signalfd_siginfo si;
                while (::read(signal_fd, &si, sizeof(si)) == sizeof(si)) {
                }
                running_ = false;
            } else if (http_.owns(fd)) {
                http_.on_event(fd, events[i].events);
            }
        }
        http_.poll_timeouts(now_ms());

        if (cfg_.auto_discover && now_ms() >= next_scan_ms_) {
            scan();
            next_scan_ms_ = now_ms() + cfg_.scan_interval_ms;
        }
    }
    if (signal_fd >= 0) {
        ::close(signal_fd);
    }
    MLOG_INFO("bye");
    return 0;
}

bool Service::http_get(const std::string& url, std::string* body, std::string* err) {
    ParsedUrl u;
    if (!parse_http_url(url, &u, err)) {
        return false;
    }
    int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        if (err) *err = std::string("socket: ") + std::strerror(errno);
        return false;
    }
    timeval tv;
    tv.tv_sec = 0;
    tv.tv_usec = 800000;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

    sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(u.port));
    if (::inet_pton(AF_INET, u.host.c_str(), &addr.sin_addr) != 1) {
        ::close(fd);
        if (err) *err = "无法解析 host: " + u.host;
        return false;
    }
    if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        ::close(fd);
        if (err) *err = std::string("connect ") + u.host + ":" + std::to_string(u.port) + ": " +
                        std::strerror(errno);
        return false;
    }

    std::ostringstream req;
    req << "GET " << u.path << " HTTP/1.0\r\nHost: " << u.host << "\r\nConnection: close\r\n\r\n";
    std::string raw = req.str();
    if (::send(fd, raw.data(), raw.size(), MSG_NOSIGNAL) < 0) {
        ::close(fd);
        if (err) *err = std::string("send: ") + std::strerror(errno);
        return false;
    }

    std::string resp;
    char buf[8192];
    while (true) {
        ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
        if (n > 0) {
            resp.append(buf, static_cast<size_t>(n));
            if (resp.size() > 4 * 1024 * 1024) {
                break;
            }
            continue;
        }
        break;
    }
    ::close(fd);

    size_t hdr = resp.find("\r\n\r\n");
    if (hdr == std::string::npos) {
        if (err) *err = "HTTP 响应不完整";
        return false;
    }
    *body = resp.substr(hdr + 4);
    return true;
}

void Service::scan() {
    if (!cfg_.auto_discover) {
        return;
    }
    std::string body;
    std::string err;
    if (!http_get(cfg_.srs_api + "/api/v1/streams/", &body, &err)) {
        int64_t now = now_ms();
        if (now - last_scan_error_ms_ > 10000) {
            last_scan_error_ms_ = now;
            MLOG_WARN("查询 SRS API 失败：%s", err.c_str());
        }
        return;
    }

    nlohmann::json api = nlohmann::json::parse(body, nullptr, false);
    if (api.is_discarded()) {
        MLOG_WARN("SRS API 返回非 JSON");
        return;
    }

    std::vector<std::string> streams = pick_streams(api, cfg_.app, cfg_.prefix);
    // 本服务自己推回 SRS 的产物（<stream>_<engine>）不能再次作为输入，否则会级联转码。
    streams.erase(std::remove_if(streams.begin(), streams.end(),
                                [this](const std::string& s) {
                                    for (const auto& e : cfg_.engines) {
                                        std::string suffix = "_" + e.name;
                                        if (s.size() > suffix.size() &&
                                            s.compare(s.size() - suffix.size(), suffix.size(),
                                                      suffix) == 0) {
                                            return true;
                                        }
                                    }
                                    return false;
                                }),
                  streams.end());
    cleanup_finished();

    std::lock_guard<std::mutex> lock(mu_);
    int64_t now = now_ms();

    // 已结束但还留在表里的任务：清掉并进入退避，避免频繁重连。
    for (auto it = jobs_.begin(); it != jobs_.end();) {
        if (!it->second->running()) {
            std::string stream = it->first;
            backoff_until_ms_[stream] = now + cfg_.restart_backoff_ms;
            manual_jobs_.erase(stream);
            it->second->join();
            MLOG_WARN("[%s] 任务已结束%s%s", stream.c_str(),
                      it->second->last_error().empty() ? "" : "：",
                      it->second->last_error().c_str());
            it = jobs_.erase(it);
        } else {
            ++it;
        }
    }

    for (const auto& s : streams) {
        miss_count_[s] = 0;
        if (jobs_.count(s) > 0) {
            continue;
        }
        auto backoff = backoff_until_ms_.find(s);
        if (backoff != backoff_until_ms_.end() && now < backoff->second) {
            continue;
        }
        std::string job_err;
        if (!create_job(s, cfg_.engines, &job_err)) {
            backoff_until_ms_[s] = now + cfg_.restart_backoff_ms;
            MLOG_WARN("[%s] 创建转码任务失败：%s", s.c_str(), job_err.c_str());
        }
    }

    // 连续两次扫描都看不到的流，认为已停止推流，释放资源。
    for (auto it = jobs_.begin(); it != jobs_.end();) {
        const std::string& s = it->first;
        if (manual_jobs_.count(s) > 0) {
            // 手动创建的任务（名字可能不带 prefix）不参与自动回收。
            ++it;
            continue;
        }
        if (std::find(streams.begin(), streams.end(), s) == streams.end()) {
            miss_count_[s] += 1;
            if (miss_count_[s] >= 2) {
                MLOG_INFO("[%s] 输入流已停止，回收任务", s.c_str());
                it->second->request_stop();
                it->second->join();
                backoff_until_ms_.erase(s);
                miss_count_.erase(s);
                it = jobs_.erase(it);
                continue;
            }
        }
        ++it;
    }
}

bool Service::create_job(const std::string& stream, const std::vector<EngineConfig>& engines,
                         std::string* err) {
    std::unique_ptr<TranscodeJob> job(new TranscodeJob());
    ServiceConfig cfg = cfg_;
    cfg.engines = engines;
    std::string local_err;
    if (!job->start(cfg, stream, &local_err)) {
        if (err) *err = local_err;
        return false;
    }
    MLOG_INFO("[%s] 转码任务已启动", stream.c_str());
    jobs_[stream] = std::move(job);
    return true;
}

void Service::remove_job(const std::string& stream) {
    std::unique_ptr<TranscodeJob> job;
    {
        std::lock_guard<std::mutex> lock(mu_);
        auto it = jobs_.find(stream);
        if (it == jobs_.end()) {
            return;
        }
        job = std::move(it->second);
        jobs_.erase(it);
        manual_jobs_.erase(stream);
        miss_count_.erase(stream);
        backoff_until_ms_[stream] = now_ms() + cfg_.restart_backoff_ms;
    }
    job->request_stop();
    job->join();
    MLOG_INFO("[%s] 转码任务已停止", stream.c_str());
}

void Service::stop_all_jobs() {
    std::map<std::string, std::unique_ptr<TranscodeJob>> jobs;
    {
        std::lock_guard<std::mutex> lock(mu_);
        jobs.swap(jobs_);
    }
    for (auto& kv : jobs) {
        kv.second->request_stop();
    }
    for (auto& kv : jobs) {
        kv.second->join();
    }
}

void Service::cleanup_finished() {
    // 扫描期间已在上层处理，这里只保留接口语义，避免重复加锁。
}

size_t Service::job_count() {
    std::lock_guard<std::mutex> lock(mu_);
    return jobs_.size();
}

nlohmann::json Service::status_json() {
    nlohmann::json j;
    j["ok"] = true;

    nlohmann::json svc;
    svc["listen"] = cfg_.http_host + ":" + std::to_string(http_.port());
    svc["srs_api"] = cfg_.srs_api;
    svc["srs_rtmp"] = cfg_.srs_rtmp;
    svc["app"] = cfg_.app;
    svc["prefix"] = cfg_.prefix;
    svc["auto"] = cfg_.auto_discover;
    svc["scan_interval_ms"] = cfg_.scan_interval_ms;
    svc["uptime_s"] = static_cast<double>(now_ms() - started_ms_) / 1000.0;
    svc["engines"] = engines_to_json(cfg_.engines);
    j["service"] = svc;

    std::lock_guard<std::mutex> lock(mu_);
    nlohmann::json jobs = nlohmann::json::array();
    uint64_t running = 0;
    uint64_t video_frames = 0;
    uint64_t audio_frames = 0;
    uint64_t bytes = 0;
    uint64_t errors = 0;
    for (auto& kv : jobs_) {
        nlohmann::json job = kv.second->to_json();
        if (job.value("running", false)) {
            running += 1;
        }
        for (const auto& e : job["engines"]) {
            video_frames += e.value("video_frames", 0ULL);
            audio_frames += e.value("audio_frames", 0ULL);
            bytes += e.value("video_bytes", 0ULL) + e.value("audio_bytes", 0ULL);
        }
        errors += job.value("errors", 0ULL);
        jobs.push_back(job);
    }
    j["jobs"] = jobs;

    nlohmann::json totals;
    totals["jobs"] = jobs_.size();
    totals["running"] = running;
    totals["video_frames"] = video_frames;
    totals["audio_frames"] = audio_frames;
    totals["bytes"] = bytes;
    totals["errors"] = errors;
    j["totals"] = totals;
    return j;
}

media::HttpResponse Service::create_job_response(const nlohmann::json& body) {
    std::string stream = body.value("stream", std::string());
    if (stream.empty()) {
        return media::HttpResponse::json(400, "{\"ok\":false,\"error\":\"stream 必填\"}");
    }
    if (stream.find('/') != std::string::npos) {
        return media::HttpResponse::json(400, "{\"ok\":false,\"error\":\"stream 不能包含 /\"}");
    }

    std::vector<EngineConfig> engines = cfg_.engines;
    auto it = body.find("engines");
    if (it != body.end()) {
        if (!it->is_array() || it->empty()) {
            return media::HttpResponse::json(400,
                                             "{\"ok\":false,\"error\":\"engines 必须是非空数组\"}");
        }
        std::vector<EngineConfig> parsed;
        for (const auto& item : *it) {
            EngineConfig e;
            std::string err;
            if (item.is_string()) {
                if (!builtin_engine(item.get<std::string>(), &e)) {
                    return media::HttpResponse::json(
                        400, "{\"ok\":false,\"error\":\"未知档位: " + item.get<std::string>() + "\"}");
                }
            } else if (!parse_engine(item, &e, &err)) {
                return media::HttpResponse::json(400,
                                                 "{\"ok\":false,\"error\":\"" + err + "\"}");
            }
            parsed.push_back(e);
        }
        engines = parsed;
    }

    {
        std::lock_guard<std::mutex> lock(mu_);
        if (jobs_.count(stream) > 0) {
            return media::HttpResponse::json(409,
                                             "{\"ok\":false,\"error\":\"任务已存在\"}");
        }
    }

    std::string err;
    bool ok = false;
    {
        std::lock_guard<std::mutex> lock(mu_);
        ok = create_job(stream, engines, &err);
        if (ok) {
            backoff_until_ms_[stream] = 0;
            manual_jobs_.insert(stream);
            miss_count_[stream] = 0;
        }
    }
    if (!ok) {
        nlohmann::json resp;
        resp["ok"] = false;
        resp["error"] = err;
        return media::HttpResponse::json(500, resp.dump());
    }

    nlohmann::json resp;
    resp["ok"] = true;
    {
        std::lock_guard<std::mutex> lock(mu_);
        auto it2 = jobs_.find(stream);
        resp["job"] = it2 == jobs_.end() ? nlohmann::json::object() : it2->second->to_json();
    }
    return media::HttpResponse::json(200, resp.dump());
}

media::HttpResponse Service::handle_http(const media::HttpRequest& req) {
    try {
        if (req.method == "GET" && (req.path == "/api/status" || req.path == "/api/state" ||
                                   req.path == "/api/jobs")) {
            return media::HttpResponse::json(200, status_json().dump());
        }
        if (req.method == "GET" && req.path == "/api/health") {
            nlohmann::json j;
            j["ok"] = true;
            j["uptime_s"] = static_cast<double>(now_ms() - started_ms_) / 1000.0;
            return media::HttpResponse::json(200, j.dump());
        }
        if (req.method == "GET" && req.path == "/api/engines") {
            nlohmann::json j;
            j["ok"] = true;
            j["engines"] = engines_to_json(cfg_.engines);
            return media::HttpResponse::json(200, j.dump());
        }
        if (req.method == "POST" && req.path == "/api/jobs") {
            nlohmann::json body =
                nlohmann::json::parse(req.body.empty() ? std::string("{}") : req.body);
            return create_job_response(body);
        }
        if (req.method == "POST" && req.path == "/api/jobs/stop") {
            nlohmann::json body =
                nlohmann::json::parse(req.body.empty() ? std::string("{}") : req.body);
            std::string stream = body.value("stream", std::string());
            if (!stream.empty()) {
                remove_job(stream);
            } else {
                stop_all_jobs();
            }
            nlohmann::json j;
            j["ok"] = true;
            return media::HttpResponse::json(200, j.dump());
        }
        if (req.method == "DELETE" && req.path.rfind("/api/jobs/", 0) == 0) {
            std::string stream = req.path.substr(std::string("/api/jobs/").size());
            if (stream.empty()) {
                stop_all_jobs();
            } else {
                remove_job(stream);
            }
            nlohmann::json j;
            j["ok"] = true;
            return media::HttpResponse::json(200, j.dump());
        }
        return media::HttpResponse::json(404, "{\"ok\":false,\"error\":\"not found\"}");
    } catch (const std::exception& e) {
        nlohmann::json err;
        err["ok"] = false;
        err["error"] = e.what();
        return media::HttpResponse::json(500, err.dump());
    }
}

}  // namespace transcoder
