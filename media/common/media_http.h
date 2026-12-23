#ifndef MEDIA_COMMON_HTTP_H
#define MEDIA_COMMON_HTTP_H

#include <cstdint>
#include <functional>
#include <map>
#include <string>
#include <unordered_map>

namespace media {

struct HttpRequest {
    std::string method;
    std::string path;   // 不含 query
    std::string query;
    std::map<std::string, std::string> headers;  // key 统一小写
    std::string body;

    std::string header(const std::string& key) const;
    bool is_get(const char* p) const;
    bool is_post(const char* p) const;
};

struct HttpResponse {
    int status = 200;
    std::string content_type = "application/json; charset=utf-8";
    std::string body;

    static HttpResponse json(int status, const std::string& body);
    static HttpResponse text(int status, const std::string& body);
};

using HttpHandler = std::function<HttpResponse(const HttpRequest&)>;

// 极简 epoll HTTP/1.1 服务端：短连接（Connection: close），只处理 GET/POST/OPTIONS。
// 与 netem_gateway.py 的 http_response 保持相同的响应头和状态码语义。
class HttpServer {
public:
    HttpServer();
    ~HttpServer();
    HttpServer(const HttpServer&) = delete;
    HttpServer& operator=(const HttpServer&) = delete;

    bool listen_on(const std::string& host, int port, std::string* err);
    void attach_epoll(int epfd) { epfd_ = epfd; }
    int listen_fd() const { return listen_fd_; }
    int port() const { return port_; }
    void set_handler(HttpHandler handler) { handler_ = std::move(handler); }

    void on_accept();
    bool owns(int fd) const { return conns_.count(fd) > 0; }
    void on_event(int fd, uint32_t events);
    void poll_timeouts(int64_t now);

    static std::string serialize(const HttpResponse& resp);
    static const char* reason_phrase(int status);

private:
    struct Conn {
        int fd = -1;
        std::string in;
        std::string out;
        size_t out_sent = 0;
        int64_t last_active = 0;
        bool responded = false;
    };

    bool parse_request(Conn* c, HttpRequest* req, int* error_status);
    void process(Conn* c);
    void queue_response(Conn* c, const HttpResponse& resp);
    void flush(Conn* c);
    void close_conn(int fd);
    void update_events(Conn* c);

    int listen_fd_ = -1;
    int port_ = 0;
    int epfd_ = -1;
    HttpHandler handler_;
    std::unordered_map<int, Conn> conns_;
};

}  // namespace media

#endif  // MEDIA_COMMON_HTTP_H
