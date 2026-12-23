#include "common/media_log.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <mutex>

namespace media {
namespace {

std::mutex g_mutex;
int g_level = kLogInfo;
std::string g_tag = "media";

const char* level_name(int level) {
    switch (level) {
        case kLogDebug: return "debug";
        case kLogInfo: return "info";
        case kLogWarn: return "warn";
        case kLogError: return "error";
        default: return "info";
    }
}

}  // namespace

void log_set_level(int level) {
    std::lock_guard<std::mutex> lock(g_mutex);
    g_level = level;
}

int log_level() {
    std::lock_guard<std::mutex> lock(g_mutex);
    return g_level;
}

void log_set_tag(const std::string& tag) {
    std::lock_guard<std::mutex> lock(g_mutex);
    g_tag = tag.empty() ? "media" : tag;
}

void log_init_from_env() {
    const char* lv = std::getenv("MEDIA_LOG_LEVEL");
    if (!lv || !*lv) {
        return;
    }
    if (std::strcmp(lv, "debug") == 0) {
        log_set_level(kLogDebug);
    } else if (std::strcmp(lv, "warn") == 0) {
        log_set_level(kLogWarn);
    } else if (std::strcmp(lv, "error") == 0) {
        log_set_level(kLogError);
    } else {
        log_set_level(kLogInfo);
    }
}

void log_message(int level, const char* fmt, ...) {
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        if (level < g_level) {
            return;
        }
    }

    // 时间戳精确到毫秒，便于和 SRS 日志、抓包时间对齐。
    auto now = std::chrono::system_clock::now();
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()) % 1000;
    std::time_t secs = std::chrono::system_clock::to_time_t(now);
    std::tm tmv{};
    localtime_r(&secs, &tmv);

    char head[64];
    snprintf(head, sizeof(head), "%04d-%02d-%02d %02d:%02d:%02d.%03d",
             tmv.tm_year + 1900, tmv.tm_mon + 1, tmv.tm_mday,
             tmv.tm_hour, tmv.tm_min, tmv.tm_sec, static_cast<int>(ms.count()));

    char body[4096];
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(body, sizeof(body), fmt, ap);
    va_end(ap);

    std::lock_guard<std::mutex> lock(g_mutex);
    fprintf(stdout, "[%s][%s][%s] %s\n", head, g_tag.c_str(), level_name(level), body);
    fflush(stdout);
}

}  // namespace media
