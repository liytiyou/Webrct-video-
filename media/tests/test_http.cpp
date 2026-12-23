#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <atomic>
#include <cstring>
#include <string>
#include <thread>

#include "common/media_http.h"
#include "common/media_time.h"
#include "tests/test_util.h"

namespace {

std::string http_roundtrip(int port, const std::string& request) {
    int fd = ::socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) {
        return "";
    }
    sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(port));
    ::inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    if (::connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) != 0) {
        ::close(fd);
        return "";
    }
    ::send(fd, request.data(), request.size(), MSG_NOSIGNAL);

    std::string resp;
    char buf[4096];
    while (true) {
        ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
        if (n <= 0) {
            break;
        }
        resp.append(buf, static_cast<size_t>(n));
    }
    ::close(fd);
    return resp;
}

}  // namespace

TEST(HttpSerialize) {
    media::HttpResponse r = media::HttpResponse::json(200, "{\"ok\":true}");
    std::string raw = media::HttpServer::serialize(r);
    CHECK(raw.find("HTTP/1.1 200 OK\r\n") == 0);
    CHECK(raw.find("Content-Type: application/json; charset=utf-8\r\n") != std::string::npos);
    CHECK(raw.find("Content-Length: 11\r\n") != std::string::npos);
    CHECK(raw.find("Access-Control-Allow-Origin: *\r\n") != std::string::npos);
    CHECK(raw.find("Connection: close\r\n") != std::string::npos);
    CHECK(raw.size() >= 4 && raw.compare(raw.size() - 11, 11, "{\"ok\":true}") == 0);
}

TEST(HttpReasonPhrase) {
    CHECK_EQ(std::string(media::HttpServer::reason_phrase(204)), std::string("No Content"));
    CHECK_EQ(std::string(media::HttpServer::reason_phrase(404)), std::string("Not Found"));
    CHECK_EQ(std::string(media::HttpServer::reason_phrase(413)), std::string("Payload Too Large"));
}

TEST(HttpServerEndToEnd) {
    int epfd = ::epoll_create1(0);
    CHECK(epfd >= 0);

    media::HttpServer srv;
    srv.attach_epoll(epfd);
    std::string err;
    CHECK(srv.listen_on("127.0.0.1", 0, &err));
    CHECK(srv.port() > 0);

    srv.set_handler([](const media::HttpRequest& req) {
        if (req.is_post("/echo")) {
            return media::HttpResponse::json(200, "{\"body\":\"" + req.body + "\"}");
        }
        if (req.is_get("/api/state")) {
            return media::HttpResponse::json(200, "{\"ok\":true}");
        }
        if (req.method == "GET" && req.path == "/api/bad") {
            return media::HttpResponse::json(500, "{\"ok\":false}");
        }
        return media::HttpResponse::json(404, "{\"ok\":false,\"error\":\"not found\"}");
    });

    std::atomic<bool> stop(false);
    std::thread loop([&]() {
        epoll_event evs[16];
        while (!stop.load()) {
            int n = ::epoll_wait(epfd, evs, 16, 30);
            for (int i = 0; i < n; ++i) {
                int fd = evs[i].data.fd;
                if (fd == srv.listen_fd()) {
                    srv.on_accept();
                } else if (srv.owns(fd)) {
                    srv.on_event(fd, evs[i].events);
                }
            }
            srv.poll_timeouts(media::now_ms());
        }
    });

    std::string get_resp = http_roundtrip(srv.port(), "GET /api/state HTTP/1.1\r\nHost: t\r\n\r\n");
    CHECK(get_resp.find("HTTP/1.1 200 OK") == 0);
    CHECK(get_resp.find("{\"ok\":true}") != std::string::npos);

    std::string post_resp = http_roundtrip(
        srv.port(),
        "POST /echo HTTP/1.1\r\nHost: t\r\nContent-Length: 5\r\nContent-Type: application/json\r\n\r\nhello");
    CHECK(post_resp.find("HTTP/1.1 200 OK") == 0);
    CHECK(post_resp.find("{\"body\":\"hello\"}") != std::string::npos);

    std::string not_found = http_roundtrip(srv.port(), "GET /nope HTTP/1.1\r\nHost: t\r\n\r\n");
    CHECK(not_found.find("HTTP/1.1 404 Not Found") == 0);

    std::string options = http_roundtrip(
        srv.port(), "OPTIONS /api/state HTTP/1.1\r\nHost: t\r\nOrigin: http://x\r\n\r\n");
    CHECK(options.find("HTTP/1.1 204 No Content") == 0);

    std::string method = http_roundtrip(srv.port(), "PUT /api/state HTTP/1.1\r\nHost: t\r\n\r\n");
    CHECK(method.find("HTTP/1.1 405 Method Not Allowed") == 0);

    stop.store(true);
    loop.join();
    ::close(epfd);
}
