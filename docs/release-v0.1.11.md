# Just A Player 0.1.11

- **Windows 网易云连接稳定性**：升级 Frida 至 17.32.1，修复 17.25.1 的 Windows 注入器在连接网易云音乐时导致客户端渲染进程或主进程退出的问题，不再出现注入失败和网易云闪退。
- **客户端接口自适应**：先按已验证客户端版本走快速路径，再从已加载的客户端模块中按接口形状解析播放器、进度和音频设备对象；兼容 3.1.41 / 3.1.42 及网页层模块编号变化，强制接管仍保留数据长度、时间戳和内存边界校验。
- **原始 FLAC 安全校验**：校验原始压缩包和对应解码帧的时间戳与帧数，无法确认对应关系或缺少时间戳时停止接管，避免错误音频流进入后续处理。
- **输出设备读回确认**：切换或恢复网易云输出设备时等待客户端确认并重新读取设备状态，丢弃过期的设备枚举响应，确保只以最新、完全匹配的设备状态确认恢复成功。
- **暂停与跳转同步**：暂停、恢复和显式跳转使用同一播放位置检查点；抑制恢复瞬间的零进度回报和冻结进度，避免错误跳回开头或重复重置解码流。

Windows、macOS 和 Linux 提供 x64 与 ARM64 安装包。Android 提供签名 Universal Release APK。各安装格式均提供 with-midi 和 without-midi 两种版本，均支持导入 SF2。

## English

- **Windows NetEase connection stability:** Upgraded Frida to 17.32.1, fixing the 17.25.1 Windows injector terminating the NetEase Cloud Music main or renderer process during connection, which previously caused injection failures and client exits.
- **Client interface adaptation:** Keeps the verified-version fast path, then resolves player, progress and audio-device objects by API shape from already-loaded client exports. Supports 3.1.41 / 3.1.42 and web-app module-number changes; forced takeover still validates packet lengths, timestamps and memory boundaries.
- **Raw FLAC safety checks:** Verifies timestamps and frame counts between original compressed packets and decoded frames, stopping takeover when correspondence cannot be confirmed or timestamps are missing so invalid audio never enters downstream processing.
- **Output-device readback confirmation:** Waits for the client to confirm output-device changes and reads the device state again, discarding stale enumeration responses and accepting restoration only when the latest device matches exactly.
- **Pause and seek synchronization:** Pause, resume and explicit seeks share one position checkpoint, suppressing transient zero progress and frozen progress so playback does not incorrectly jump to the start or reset the decoder stream twice.

Windows, macOS and Linux installers are available for x64 and ARM64. Android downloads are signed Universal Release APKs. Both with-midi and without-midi editions support imported SF2 banks.
