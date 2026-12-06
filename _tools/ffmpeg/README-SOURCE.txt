ffmpeg.exe 来源与构建说明
=========================

随包分发的 ffmpeg.exe 是一个**独立可执行程序**（HARMONIC 仅通过子进程调用它做音频解码，
不链接其库、不修改其代码），因此它不与 HARMONIC 自身代码构成组合作品。

一、二进制来源
--------------
构建提供方：BtbN / FFmpeg-Builds（GitHub Releases）
  项目主页：https://github.com/BtbN/FFmpeg-Builds
  （已迁移/重定向至：https://github.com/FFmpeg-Builds/FFmpeg-Builds）
  FFmpeg 官方下载页：https://ffmpeg.org/download.html

本次使用的资产：
  名称：ffmpeg-master-latest-win64-lgpl.zip
  地址：https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip
  发布日期：2026-12-04（tag: latest）
  压缩包字节数：179572438
  SHA256（压缩包）：4ba3b0cad1849e2ae750d342ee62e117cd859239b16c83c385c562381903ec7e
  （该值与 GitHub Release API 为资产公布的 digest 一致，可复核）

  包内 bin/ffmpeg.exe 字节数：139254784
  SHA256（exe）：8DC29F3DB8A578ECBCF1589F68AF7F2F49360D1C6D5CEA5F56DCEC376F987DFD

  ffmpeg -version 版本行：
  ffmpeg version N-129501-g48f73e9288-20261204 Copyright (c) 2000-2026 the FFmpeg developers

二、许可证
----------
该构建为 **LGPL 构建**：configure 中不含 --enable-gpl，且显式 --disable-libx264
--disable-libx265 --disable-libfdk-aac。构建时启用了 --enable-version3，即整体按
**LGPL v3**（而非 LGPL v2.1）授权。

  LICENSE.txt          —— 构建自带的 GNU LGPL v3 全文（原 zip 根目录 LICENSE.txt，逐字节复制）
  COPYING.GPLv3.txt    —— GNU GPL v3 全文（LGPLv3 通过引用并入 GPLv3 条款，故一并提供；
                          来源 https://www.gnu.org/licenses/gpl-3.0.txt）

三、源码获取
------------
FFmpeg 源码：https://ffmpeg.org/download.html （对应源码快照可用 git 提交 48f73e9288 获取，
  或 https://github.com/FFmpeg/FFmpeg/tree/48f73e9288）
构建脚本与补丁：https://github.com/BtbN/FFmpeg-Builds
第三方外部库（该构建静态链接的 LGPL/兼容许可库，如 libmp3lame、libopus、libvorbis、
  libdav1d、libaom、libsvtav1、libwebp 等）源码入口见构建脚本的 scripts.d 目录。

四、说明
--------
- 该 exe 未做任何修改，直接取自上述官方发布压缩包。
- 被替换的旧文件保留为 ffmpeg.exe.gpl.bak（Jellyfin 8.1.2 GPLv3 构建，含 --enable-gpl
  --enable-version3 --enable-libx264 --enable-libx265 --enable-libfdk-aac）。
  确认新构建验收通过后，可删除该备份（不应随安装包分发）。
- ffprobe 未随包，故本目录未更新 ffprobe.exe；如后续随包需同步替换为同一 LGPL 构建。
