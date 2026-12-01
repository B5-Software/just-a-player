# Just A Player 0.1.10

- macOS 接入本地网易云音乐（`com.netease.163music`）：通过 macOS 14.2+ 公开的 CoreAudio Process Tap 实时捕获进程 PCM 音频流交由 Rust 引擎输出（支持自动静音原客户端、监听模式切换及 DAC 切换无感重建），并结合辅助功能后台控制播放/暂停、切歌、循环/随机、喜欢、音量与桌面歌词；完整版与原生轻量版均支持。
- 修复 macOS CoreAudio Hog 独占模式协商：直接查询并切换 `kAudioStreamPropertyAvailablePhysicalFormats` / `kAudioStreamPropertyPhysicalFormat` 硬件物理格式，解决整数 USB/HDMI DAC 与纯浮点内置扬声器上的独占打开报错，并显示真实硬件物理格式表。
- macOS 新增桌面壁纸模式：使用原生 `NSWindow` 桌面层级（位于系统壁纸之上、桌面图标之下），支持鼠标跟随、日期时间叠加与主窗口显示时自动静默。
- 按 Apple macOS HIG 规范更新应用与托盘图标：`icon.icns` 采用标准 824×824 留白圆角与完整多分辨率；完整版与轻量版菜单栏图标均改为 18pt Retina 单色模板图，开发模式同步设置 Dock 图标。

Windows、macOS 和 Linux 提供 x64 与 ARM64 安装包。Android 提供签名 Universal Release APK。各安装格式均提供 with-midi 和 without-midi 两种版本，均支持导入 SF2。

## English

- Added macOS local NetEase Cloud Music (`com.netease.163music`) integration via the public macOS 14.2+ CoreAudio Process Tap API and Accessibility menu controls. Captures process Float32 PCM directly into the Rust engine (with automatic mute-when-tapped, monitor toggle, and seamless stream reset on DAC switches) along with background playback, repeat/shuffle, like, volume, and lyrics controls in both full and native lightweight modes.
- Fixed macOS CoreAudio Hog exclusive mode format negotiation by querying `kAudioStreamPropertyAvailablePhysicalFormats` and explicitly switching `kAudioStreamPropertyPhysicalFormat` with lock verification, fixing exclusive-mode rejections on both integer USB/HDMI DACs and float-only built-in speakers while reporting true hardware physical capabilities.
- Added macOS desktop wallpaper mode using a native `NSWindow` at desktop level (above the static wallpaper and below desktop icons), supporting pointer tracking, date/time overlays, and automatic suspension while the main window is visible.
- Updated macOS icons to follow Apple HIG: regenerated `icon.icns` with standard 824×824 padded squircle geometry across all iconset sizes, switched both full and lightweight menu bar icons to 18pt Retina monochrome template images, and set the macOS Dock icon during development.

Windows, macOS and Linux installers are available for x64 and ARM64. Android downloads are signed Universal Release APKs. Both with-midi and without-midi editions support imported SF2 banks.
