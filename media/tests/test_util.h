#ifndef MEDIA_TESTS_TEST_UTIL_H
#define MEDIA_TESTS_TEST_UTIL_H

#include <cmath>
#include <cstdio>
#include <functional>
#include <sstream>
#include <string>
#include <vector>

namespace testing {

struct TestCase {
    std::string name;
    std::function<void()> fn;
};

inline std::vector<TestCase>& registry() {
    static std::vector<TestCase> r;
    return r;
}

inline int& checks() {
    static int c = 0;
    return c;
}

inline int& failures() {
    static int f = 0;
    return f;
}

inline std::string& current_test() {
    static std::string s;
    return s;
}

struct Registrar {
    Registrar(const char* name, std::function<void()> fn) {
        registry().push_back(TestCase{name, std::move(fn)});
    }
};

inline void report_failure(const char* file, int line, const std::string& msg) {
    ++failures();
    fprintf(stderr, "  [失败] %s:%d %s\n", file, line, msg.c_str());
}

template <typename A, typename B>
void check_eq(const char* file, int line, const char* expr, const A& a, const B& b) {
    ++checks();
    if (!(a == b)) {
        std::ostringstream os;
        os << expr << " 期望 " << b << " 实际 " << a;
        report_failure(file, line, os.str());
    }
}

inline void check_true(const char* file, int line, const char* expr, bool ok) {
    ++checks();
    if (!ok) {
        report_failure(file, line, std::string(expr) + " 为 false");
    }
}

inline void check_near(const char* file, int line, const char* expr, double a, double b, double eps) {
    ++checks();
    if (std::fabs(a - b) > eps) {
        std::ostringstream os;
        os << expr << " 期望 " << b << " 实际 " << a;
        report_failure(file, line, os.str());
    }
}

}  // namespace testing

#define TEST(name)                                              \
    static void name();                                         \
    static ::testing::Registrar reg_##name(#name, name);        \
    static void name()

#define CHECK(cond) ::testing::check_true(__FILE__, __LINE__, #cond, (cond))
#define CHECK_EQ(a, b) ::testing::check_eq(__FILE__, __LINE__, #a, (a), (b))
#define CHECK_NEAR(a, b, eps) ::testing::check_near(__FILE__, __LINE__, #a, (a), (b), (eps))

#endif  // MEDIA_TESTS_TEST_UTIL_H
