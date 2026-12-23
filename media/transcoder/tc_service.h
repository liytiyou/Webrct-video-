#ifndef TRANSCODER_TC_SERVICE_H
#define TRANSCODER_TC_SERVICE_H

#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <string>

#include "common/media_http.h"
#include "transcoder/tc_config.h"
#include "transcoder/tc_pipeline.h"

namespace transcoder {

// 转码服务：HTTP 控制面 + 可选自动发现（轮询 SRS API，按 app/prefix 建任务）。
// 事件循环只有一个线程，每个转码任务自带线程。
class Service {
public:
    Service();
    ~Service();
    Service(const Service&) = delete;
    Service& operator=(const Service&) = delete;

    bool start(const ServiceConfig& cfg, std::string* err);
    int run();
    void stop() { running_ = false; }

    media::HttpResponse handle_http(const media::HttpRequest& req);
    nlohmann::json status_json();
    size_t job_count();

private:
    void scan();
    bool create_job(const std::string& stream, const std::vector<EngineConfig>& engines,
                    std::string* err);
    void remove_job(const std::string& stream);
    void stop_all_jobs();
    void cleanup_finished();
    bool http_get(const std::string& url, std::string* body, std::string* err);
    media::HttpResponse create_job_response(const nlohmann::json& body);

    ServiceConfig cfg_;
    int epfd_ = -1;
    media::HttpServer http_;
    bool running_ = false;
    int64_t started_ms_ = 0;
    int64_t next_scan_ms_ = 0;
    int64_t last_scan_error_ms_ = 0;

    std::mutex mu_;
    std::map<std::string, std::unique_ptr<TranscodeJob>> jobs_;
    std::map<std::string, int64_t> backoff_until_ms_;
    std::map<std::string, int> miss_count_;
    // 通过 HTTP 手动创建的任务不受自动发现回收逻辑影响。
    std::set<std::string> manual_jobs_;
};

}  // namespace transcoder

#endif  // TRANSCODER_TC_SERVICE_H
