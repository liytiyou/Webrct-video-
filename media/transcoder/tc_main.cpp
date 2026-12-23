#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "common/media_log.h"
#include "transcoder/tc_service.h"

namespace {

void usage() {
    printf("用法：transcoder [选项]\n");
    printf("  --http host:port      HTTP 控制面监听，默认 0.0.0.0:19950\n");
    printf("  --srs-api URL         SRS API，默认 http://127.0.0.1:11985\n");
    printf("  --srs-rtmp URL        SRS RTMP，默认 rtmp://127.0.0.1:11935\n");
    printf("  --app NAME            业务 app，默认 rtc-netlab\n");
    printf("  --prefix P            自动转码的流名前缀，默认 pub-\n");
    printf("  --engines sd,ld       转码档位，默认 sd,ld\n");
    printf("  --scan-ms N           自动发现轮询间隔，默认 2000\n");
    printf("  --auto / --no-auto    开关自动发现（默认开启）\n");
    printf("环境变量：TC_HTTP / TC_SRS_API / TC_SRS_RTMP / TC_APP / TC_PREFIX / TC_ENGINES /\n");
    printf("          TC_AUTO / TC_SCAN_MS / MEDIA_LOG_LEVEL\n");
}

bool split_addr(const std::string& v, std::string* host, int* port) {
    size_t pos = v.rfind(':');
    if (pos == std::string::npos) {
        return false;
    }
    *host = v.substr(0, pos);
    if (host->empty()) {
        *host = "0.0.0.0";
    }
    *port = std::atoi(v.c_str() + pos + 1);
    return *port > 0;
}

}  // namespace

int main(int argc, char** argv) {
    media::log_set_tag("transcoder");
    media::log_init_from_env();

    transcoder::ServiceConfig cfg = transcoder::config_from_env();

    for (int i = 1; i < argc; ++i) {
        std::string a = argv[i];
        auto need_value = [&]() -> const char* {
            if (i + 1 >= argc) {
                fprintf(stderr, "%s 缺少参数\n", a.c_str());
                std::exit(2);
            }
            return argv[++i];
        };

        if (a == "-h" || a == "--help") {
            usage();
            return 0;
        } else if (a == "--http") {
            std::string host;
            int port = 0;
            if (!split_addr(need_value(), &host, &port)) {
                fprintf(stderr, "--http 需要 host:port\n");
                return 2;
            }
            cfg.http_host = host;
            cfg.http_port = port;
        } else if (a == "--srs-api") {
            cfg.srs_api = need_value();
        } else if (a == "--srs-rtmp") {
            cfg.srs_rtmp = need_value();
        } else if (a == "--app") {
            cfg.app = need_value();
        } else if (a == "--prefix") {
            cfg.prefix = need_value();
        } else if (a == "--engines") {
            std::vector<transcoder::EngineConfig> engines;
            std::string err;
            if (!transcoder::parse_engines_csv(need_value(), &engines, &err)) {
                fprintf(stderr, "--engines 无效：%s\n", err.c_str());
                return 2;
            }
            cfg.engines = engines;
        } else if (a == "--scan-ms") {
            cfg.scan_interval_ms = std::atoi(need_value());
        } else if (a == "--auto") {
            cfg.auto_discover = true;
        } else if (a == "--no-auto") {
            cfg.auto_discover = false;
        } else {
            fprintf(stderr, "未知参数：%s\n", a.c_str());
            usage();
            return 2;
        }
    }

    transcoder::Service svc;
    std::string err;
    if (!svc.start(cfg, &err)) {
        MLOG_ERROR("启动失败：%s", err.c_str());
        return 1;
    }
    return svc.run();
}
