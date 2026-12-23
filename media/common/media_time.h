#ifndef MEDIA_COMMON_TIME_H
#define MEDIA_COMMON_TIME_H

#include <chrono>
#include <cstdint>
#include <ctime>
#include <string>

namespace media {

// 单调时钟，用于调度、限速、超时；不受系统时间跳变影响。
inline int64_t now_us() {
    return std::chrono::duration_cast<std::chrono::microseconds>(
               std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

inline int64_t now_ms() { return now_us() / 1000; }

inline double now_sec() { return static_cast<double>(now_us()) / 1e6; }

inline std::string format_wall_time(const char* fmt = "%Y-%m-%d %H:%M:%S") {
    std::time_t t = std::time(nullptr);
    std::tm tmv{};
    localtime_r(&t, &tmv);
    char buf[64];
    std::strftime(buf, sizeof(buf), fmt, &tmv);
    return std::string(buf);
}

}  // namespace media

#endif  // MEDIA_COMMON_TIME_H
