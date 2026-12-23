#include "common/media_http.h"

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/epoll.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <cstring>
#include <sstream>

#include "common/media_log.h"
#include "common/media_time.h"

namespace media {
namespace {

constexpr size_t kMaxHeaderBytes = 64 * 1024;
constexpr size_t kMaxBodyBytes = 8 * 1024 * 1024;
constexpr int64_t kConnTimeoutMs = 10000;

std::string lower_ascii(std::string s) {
    for (char& c : s) {
        if (c >= 'A' && c <= 'Z') {
            c = static_cast<char>(c - 'A' + 'a');
        }
    }
    return s;
}

std::string trim(const std::string& s) {
    size_t b = s.find_first_not_of(" \t\r\n");
    if (b == std::string::npos) {
        return "";
    }
    size_t e = s.find_last_not_of(" \t\r\n");
    return s.substr(b, e - b + 1);
}

}  // namespace

std::string HttpRequest::header(const std::string& key) const {
    auto it = headers.find(lower_ascii(key));
    return it == headers.end() ? std::string() : it->second;
}

bool HttpRequest::is_get(const char* p) const { return method == "GET" && path == p; }

bool HttpRequest::is_post(const char* p) const { return method == "POST" && path == p; }

HttpResponse HttpResponse::json(int status, const std::string& body) {
    HttpResponse r;
    r.status = status;
    r.body = body;
    return r;
}

HttpResponse HttpResponse::text(int status, const std::string& body) {
    HttpResponse r;
    r.status = status;
    r.content_type = "text/plain; charset=utf-8";
    r.body = body;
    return r;
}

const char* HttpServer::reason_phrase(int status) {
    switch (status) {
        case 200: return "OK";
        case 204: return "No Content";
        case 400: return "Bad Request";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 413: return "Payload Too Large";
        case 500: return "Internal Server Error";
        default: return "OK";
    }
}

std::string HttpServer::serialize(const HttpResponse& resp) {
    std::ostringstream os;
    os << "HTTP/1.1 " << resp.status << " " << reason_phrase(resp.status) << "\r\n";
    os << "Content-Type: " << resp.content_type << "\r\n";
    os << "Content-Length: " << resp.body.size() << "\r\n";
    os << "Access-Control-Allow-Origin: *\r\n";
    os << "Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n";
    os << "Access-Control-Allow-Headers: Content-Type\r\n";
    os << "Cache-Control: no-store\r\n";
    os << "Connection: close\r\n";
    os << "\r\n";
    os << resp.body;
    return os.str();
}

HttpServer::HttpServer() = default;

HttpServer::~HttpServer() {
    for (auto& kv : conns_) {
        ::close(kv.first);
    }
    conns_.clear();
    if (listen_fd_ >= 0) {
        ::close(listen_fd_);
    }
}

bool HttpServer::listen_on(const std::string& host, int port, std::string* err) {
    int fd = ::socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        if (err) *err = std::string("socket: ") + std::strerror(errno);
        return false;
    }

    int on = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));

    sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(port));
    if (host.empty() || host == "0.0.0.0") {
        addr.sin_addr.s_addr = htonl(INADDR_ANY);
    } else if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) != 1) {
        if (err) *err = "invalid listen host: " + host;
        ::close(fd);
        return false;
    }

    if (::bind(fd, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) < 0) {
        if (err) *err = std::string("bind ") + host + ":" + std::to_string(port) + ": " + std::strerror(errno);
        ::close(fd);
        return false;
    }
    if (::listen(fd, 128) < 0) {
        if (err) *err = std::string("listen: ") + std::strerror(errno);
        ::close(fd);
        return false;
    }

    listen_fd_ = fd;
    // 端口传 0 时取内核分配的临时端口，便于单测并行跑。
    sockaddr_in actual;
    socklen_t alen = sizeof(actual);
    if (::getsockname(fd, reinterpret_cast<sockaddr*>(&actual), &alen) == 0) {
        port_ = ntohs(actual.sin_port);
    } else {
        port_ = port;
    }

    if (epfd_ >= 0) {
        epoll_event ev;
        memset(&ev, 0, sizeof(ev));
        ev.events = EPOLLIN;
        ev.data.fd = fd;
        epoll_ctl(epfd_, EPOLL_CTL_ADD, fd, &ev);
    }
    return true;
}

void HttpServer::on_accept() {
    while (true) {
        sockaddr_in peer;
        socklen_t len = sizeof(peer);
        int fd = ::accept4(listen_fd_, reinterpret_cast<sockaddr*>(&peer), &len,
                           SOCK_NONBLOCK | SOCK_CLOEXEC);
        if (fd < 0) {
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                return;
            }
            if (errno == EINTR) {
                continue;
            }
            MLOG_WARN("http accept failed: %s", std::strerror(errno));
            return;
        }

        Conn c;
        c.fd = fd;
        c.last_active = now_ms();
        conns_[fd] = std::move(c);

        if (epfd_ >= 0) {
            epoll_event ev;
            memset(&ev, 0, sizeof(ev));
            ev.events = EPOLLIN;
            ev.data.fd = fd;
            epoll_ctl(epfd_, EPOLL_CTL_ADD, fd, &ev);
        }
    }
}

bool HttpServer::parse_request(Conn* c, HttpRequest* req, int* error_status) {
    size_t hdr_end = c->in.find("\r\n\r\n");
    if (hdr_end == std::string::npos) {
        if (c->in.size() > kMaxHeaderBytes) {
            *error_status = 400;
        }
        return false;
    }

    std::istringstream hs(c->in.substr(0, hdr_end));
    std::string line;
    if (!std::getline(hs, line)) {
        *error_status = 400;
        return false;
    }
    if (!line.empty() && line.back() == '\r') {
        line.pop_back();
    }

    std::istringstream ls(line);
    std::string target;
    std::string version;
    if (!(ls >> req->method >> target >> version)) {
        *error_status = 400;
        return false;
    }
    if (req->method != "GET" && req->method != "POST" && req->method != "DELETE" &&
        req->method != "OPTIONS") {
        *error_status = 405;
        return false;
    }

    size_t qpos = target.find('?');
    if (qpos == std::string::npos) {
        req->path = target;
    } else {
        req->path = target.substr(0, qpos);
        req->query = target.substr(qpos + 1);
    }

    while (std::getline(hs, line)) {
        if (!line.empty() && line.back() == '\r') {
            line.pop_back();
        }
        if (line.empty()) {
            continue;
        }
        size_t colon = line.find(':');
        if (colon == std::string::npos) {
            continue;
        }
        req->headers[lower_ascii(trim(line.substr(0, colon)))] = trim(line.substr(colon + 1));
    }

    size_t content_length = 0;
    std::string cl = req->header("content-length");
    if (!cl.empty()) {
        char* end = nullptr;
        unsigned long long v = std::strtoull(cl.c_str(), &end, 10);
        if (end == cl.c_str()) {
            *error_status = 400;
            return false;
        }
        content_length = static_cast<size_t>(v);
    }
    if (content_length > kMaxBodyBytes) {
        *error_status = 413;
        return false;
    }

    size_t body_start = hdr_end + 4;
    if (c->in.size() - body_start < content_length) {
        return false;  // body 还没收全
    }
    req->body = c->in.substr(body_start, content_length);
    return true;
}

void HttpServer::queue_response(Conn* c, const HttpResponse& resp) {
    c->out = serialize(resp);
    c->out_sent = 0;
    c->responded = true;
    c->in.clear();
    flush(c);
}

void HttpServer::flush(Conn* c) {
    while (c->out_sent < c->out.size()) {
        ssize_t n = ::send(c->fd, c->out.data() + c->out_sent, c->out.size() - c->out_sent,
                           MSG_NOSIGNAL);
        if (n > 0) {
            c->out_sent += static_cast<size_t>(n);
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (epfd_ >= 0) {
                epoll_event ev;
                memset(&ev, 0, sizeof(ev));
                ev.events = EPOLLIN | EPOLLOUT;
                ev.data.fd = c->fd;
                epoll_ctl(epfd_, EPOLL_CTL_MOD, c->fd, &ev);
            }
            return;
        }
        if (n < 0 && errno == EINTR) {
            continue;
        }
        close_conn(c->fd);
        return;
    }
    close_conn(c->fd);
}

void HttpServer::process(Conn* c) {
    HttpRequest req;
    int error_status = 0;
    if (!parse_request(c, &req, &error_status)) {
        if (error_status != 0) {
            queue_response(c, HttpResponse::json(error_status,
                error_status == 413 ? "{\"ok\":false,\"error\":\"body too large\"}"
                                    : "{\"ok\":false,\"error\":\"bad request\"}"));
        }
        return;
    }

    HttpResponse resp;
    if (req.method == "OPTIONS") {
        resp.status = 204;
        resp.body.clear();
    } else if (!handler_) {
        resp = HttpResponse::json(404, "{\"ok\":false,\"error\":\"not found\"}");
    } else {
        resp = handler_(req);
    }
    queue_response(c, resp);
}

void HttpServer::on_event(int fd, uint32_t events) {
    auto it = conns_.find(fd);
    if (it == conns_.end()) {
        return;
    }
    Conn* c = &it->second;
    c->last_active = now_ms();

    if (events & (EPOLLERR | EPOLLHUP)) {
        close_conn(fd);
        return;
    }

    if (events & EPOLLIN) {
        char buf[65536];
        while (true) {
            ssize_t n = ::recv(fd, buf, sizeof(buf), 0);
            if (n > 0) {
                c->in.append(buf, static_cast<size_t>(n));
                if (c->in.size() > kMaxHeaderBytes + kMaxBodyBytes) {
                    queue_response(c, HttpResponse::json(413, "{\"ok\":false,\"error\":\"body too large\"}"));
                    return;
                }
                continue;
            }
            if (n == 0) {
                close_conn(fd);  // 客户端提前断开
                return;
            }
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                break;
            }
            if (errno == EINTR) {
                continue;
            }
            close_conn(fd);
            return;
        }
    }

    if (!c->responded) {
        process(c);
        return;
    }
    if (events & EPOLLOUT) {
        flush(c);
    }
}

void HttpServer::close_conn(int fd) {
    auto it = conns_.find(fd);
    if (it == conns_.end()) {
        return;
    }
    if (epfd_ >= 0) {
        epoll_ctl(epfd_, EPOLL_CTL_DEL, fd, nullptr);
    }
    ::close(fd);
    conns_.erase(it);
}

void HttpServer::poll_timeouts(int64_t now) {
    for (auto it = conns_.begin(); it != conns_.end();) {
        if (now - it->second.last_active > kConnTimeoutMs) {
            int fd = it->first;
            if (epfd_ >= 0) {
                epoll_ctl(epfd_, EPOLL_CTL_DEL, fd, nullptr);
            }
            ::close(fd);
            it = conns_.erase(it);
        } else {
            ++it;
        }
    }
}

}  // namespace media
