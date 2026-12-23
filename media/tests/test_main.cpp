#include <cstdio>
#include <cstring>
#include <string>

#include "common/media_log.h"
#include "tests/test_util.h"

int main(int argc, char** argv) {
    media::log_set_level(media::kLogWarn);

    const char* filter = nullptr;
    if (argc > 1) {
        filter = argv[1];
    }

    int ran = 0;
    for (auto& t : testing::registry()) {
        if (filter && t.name.find(filter) == std::string::npos) {
            continue;
        }
        testing::current_test() = t.name;
        int before = testing::failures();
        printf("[运行] %s\n", t.name.c_str());
        try {
            t.fn();
        } catch (const std::exception& e) {
            testing::report_failure(__FILE__, __LINE__,
                                    std::string("异常：") + t.name + ": " + e.what());
        } catch (...) {
            testing::report_failure(__FILE__, __LINE__, "未知异常：" + t.name);
        }
        if (testing::failures() == before) {
            printf("[通过] %s\n", t.name.c_str());
        }
        ++ran;
    }

    printf("\n共 %d 个用例，%d 个断言，%d 个失败\n", ran, testing::checks(), testing::failures());
    return testing::failures() == 0 ? 0 : 1;
}
