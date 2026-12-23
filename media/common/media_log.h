#ifndef MEDIA_COMMON_LOG_H
#define MEDIA_COMMON_LOG_H

#include <cstdarg>
#include <string>

namespace media {

enum LogLevel {
    kLogDebug = 0,
    kLogInfo = 1,
    kLogWarn = 2,
    kLogError = 3,
};

// 全局日志级别，默认 info；可用环境变量 MEDIA_LOG_LEVEL=debug|info|warn|error 覆盖。
void log_set_level(int level);
int log_level();
void log_set_tag(const std::string& tag);
// 读取 MEDIA_LOG_LEVEL=debug|info|warn|error。
void log_init_from_env();

// 线程安全，带毫秒时间戳，输出到 stdout（与 SRS/网关脚本的日志重定向配合）。
void log_message(int level, const char* fmt, ...) __attribute__((format(printf, 2, 3)));

}  // namespace media

#define MLOG_DEBUG(...) ::media::log_message(::media::kLogDebug, __VA_ARGS__)
#define MLOG_INFO(...) ::media::log_message(::media::kLogInfo, __VA_ARGS__)
#define MLOG_WARN(...) ::media::log_message(::media::kLogWarn, __VA_ARGS__)
#define MLOG_ERROR(...) ::media::log_message(::media::kLogError, __VA_ARGS__)

#endif  // MEDIA_COMMON_LOG_H
