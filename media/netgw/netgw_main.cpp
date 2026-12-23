#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>

#include "common/media_log.h"
#include "netgw/netgw_server.h"

int main(int argc, char** argv) {
    media::log_set_tag("netgw");
    media::log_init_from_env();

    if (argc > 1 && (std::strcmp(argv[1], "-h") == 0 || std::strcmp(argv[1], "--help") == 0)) {
        printf("用法：netgw [--listen host:port] [--upstream host:port] [--http host:port]\n");
        printf("      [--results dir] [--max-flows N] [--idle-timeout SEC]\n");
        printf("环境变量：NETEM_LISTEN / NETEM_UPSTREAM / NETEM_HTTP / NETEM_RESULTS\n");
        return 0;
    }

    netgw::GatewayOptions opt = netgw::options_from_env();
    // 命令行参数覆盖环境变量，便于本机调试。
    for (int i = 1; i + 1 < argc; ++i) {
        std::string k = argv[i];
        std::string v = argv[i + 1];
        if (k == "--listen" || k == "--upstream" || k == "--http") {
            size_t pos = v.rfind(':');
            if (pos == std::string::npos) {
                fprintf(stderr, "参数格式错误：%s\n", v.c_str());
                return 2;
            }
            std::string host = v.substr(0, pos);
            int port = std::atoi(v.c_str() + pos + 1);
            if (k == "--listen") {
                opt.listen_host = host.empty() ? "0.0.0.0" : host;
                opt.listen_port = port;
            } else if (k == "--upstream") {
                opt.upstream_host = host;
                opt.upstream_port = port;
            } else {
                opt.http_host = host.empty() ? "0.0.0.0" : host;
                opt.http_port = port;
            }
            ++i;
        } else if (k == "--results") {
            opt.results_dir = v;
            ++i;
        } else if (k == "--max-flows") {
            opt.max_flows = std::atoi(v.c_str());
            ++i;
        } else if (k == "--idle-timeout") {
            opt.idle_timeout_sec = std::atoi(v.c_str());
            ++i;
        }
    }

    netgw::Gateway gw;
    std::string err;
    if (!gw.start(opt, &err)) {
        MLOG_ERROR("启动失败：%s", err.c_str());
        return 1;
    }
    return gw.run();
}
