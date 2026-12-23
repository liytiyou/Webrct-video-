cmake_minimum_required(VERSION 3.16)
project(srs_media LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE RelWithDebInfo)
endif()

# 统一产物目录：media/build/bin/{netgw,transcoder,media_utest}
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/bin)

add_compile_options(-Wall -Wextra -Wno-unused-parameter)

# 公共模块：日志 / epoll HTTP 控制面 / JSON 头文件（third_party 内自带 nlohmann）
add_library(media_common STATIC
  common/media_log.cpp
  common/media_http.cpp)
target_include_directories(media_common PUBLIC
  ${CMAKE_CURRENT_SOURCE_DIR}
  ${CMAKE_CURRENT_SOURCE_DIR}/third_party)
target_compile_features(media_common PUBLIC cxx_std_17)

# 阶段三：C++ 弱网网关（兼容 meet/netem/netem_gateway.py 的 UDP 端口与控制协议）
add_executable(netgw
  netgw/netem.cpp
  netgw/netgw_server.cpp
  netgw/netgw_main.cpp)
target_link_libraries(netgw PRIVATE media_common)

# 阶段二：C++ FFmpeg 转码服务
find_package(PkgConfig REQUIRED)
pkg_check_modules(FFMPEG REQUIRED IMPORTED_TARGET
  libavformat libavcodec libavutil libswscale libswresample)
find_package(Threads REQUIRED)

add_executable(transcoder
  transcoder/tc_config.cpp
  transcoder/tc_pipeline.cpp
  transcoder/tc_service.cpp
  transcoder/tc_main.cpp)
target_link_libraries(transcoder PRIVATE media_common PkgConfig::FFMPEG Threads::Threads)

enable_testing()
add_executable(media_utest
  tests/test_main.cpp
  tests/test_netem.cpp
  tests/test_http.cpp
  tests/test_transcoder_config.cpp
  tests/test_netgw_server.cpp
  netgw/netem.cpp
  netgw/netgw_server.cpp
  transcoder/tc_config.cpp)
target_link_libraries(media_utest PRIVATE media_common)
add_test(NAME media_utest COMMAND media_utest)
