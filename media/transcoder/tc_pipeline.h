#ifndef TRANSCODER_TC_PIPELINE_H
#define TRANSCODER_TC_PIPELINE_H

#include <atomic>
#include <cstdint>
#include <memory>
#include <string>
#include <thread>

#include "nlohmann/json.hpp"
#include "transcoder/tc_config.h"

namespace transcoder {

// 一路输入流的转码任务：解码一次，按多个档位分别缩放/编码/推回 SRS。
// 每个任务独立线程，统计信息用原子变量导出，服务线程只读。
class TranscodeJob {
public:
    TranscodeJob();
    ~TranscodeJob();
    TranscodeJob(const TranscodeJob&) = delete;
    TranscodeJob& operator=(const TranscodeJob&) = delete;

    // 同步完成输入/编码器/推流器初始化，失败直接返回原因；成功后启动线程。
    bool start(const ServiceConfig& cfg, const std::string& stream, std::string* err);
    void request_stop();
    void join();

    bool running() const;
    bool finished() const;
    const std::string& stream() const { return stream_; }
    int64_t started_ms() const { return started_ms_; }
    std::string last_error() const;
    nlohmann::json to_json() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
    std::thread thread_;
    std::string stream_;
    int64_t started_ms_ = 0;
};

}  // namespace transcoder

#endif  // TRANSCODER_TC_PIPELINE_H
