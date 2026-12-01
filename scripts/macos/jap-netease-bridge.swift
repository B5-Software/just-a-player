import AppKit
import ApplicationServices
import AudioToolbox
import CoreAudio
import Foundation

// Native macOS bridge for NetEase Cloud Music (com.netease.163music).
// Uses only documented macOS APIs:
// - CoreAudio Process Taps (macOS 14.2+) for per-process PCM capture & mute-when-tapped
// - Accessibility (AXUIElement) for background menu-bar transport & mode controls

private let neteaseBundleID = "com.netease.163music"
private let maxQueuedBlocks = 64
private let maxQueuedBytes = 8 * 1024 * 1024

// MARK: - Framed stdout writer ([u32le jsonLen][u32le dataLen][json][binary])

private final class FramedWriter: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.b5software.jap.bridge.stdout")
    private let fd = FileHandle.standardOutput.fileDescriptor
    private var closed = false

    func send(_ payload: [String: Any], data: Data = Data()) {
        queue.async {
            if self.closed { return }
            guard let json = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
                return
            }
            var header = Data(capacity: 8)
            var jsonLen = UInt32(json.count).littleEndian
            var dataLen = UInt32(data.count).littleEndian
            withUnsafeBytes(of: &jsonLen) { header.append(contentsOf: $0) }
            withUnsafeBytes(of: &dataLen) { header.append(contentsOf: $0) }

            if !self.writeAll(header) || !self.writeAll(json) || (!data.isEmpty && !self.writeAll(data)) {
                self.closed = true
            }
        }
    }

    func flushAndClose() {
        queue.sync {
            self.closed = true
        }
    }

    private func writeAll(_ data: Data) -> Bool {
        return data.withUnsafeBytes { raw -> Bool in
            guard let base = raw.baseAddress else { return true }
            var offset = 0
            while offset < data.count {
                let n = Darwin.write(fd, base.advanced(by: offset), data.count - offset)
                if n <= 0 {
                    if errno == EINTR { continue }
                    return false
                }
                offset += n
            }
            return true
        }
    }
}

// MARK: - Accessibility helpers for NetEase Cloud Music

private struct AXState {
    var running: Bool = false
    var pid: Int32 = 0
    var accessibility: Bool = false
    var playState: String = "stopped" // "playing" | "paused" | "stopped"
    var mode: String? = nil
    var liked: Bool? = nil
    var title: String = ""
    var artist: String = ""
}

private enum MenuControl {
    private static func attr(_ el: AXUIElement, _ name: String) -> AnyObject? {
        var val: CFTypeRef?
        return AXUIElementCopyAttributeValue(el, name as CFString, &val) == .success ? val : nil
    }

    private static func children(_ el: AXUIElement) -> [AXUIElement] {
        (attr(el, kAXChildrenAttribute) as? [AXUIElement]) ?? []
    }

    private static func title(_ el: AXUIElement) -> String {
        (attr(el, kAXTitleAttribute) as? String) ?? ""
    }

    private static func mark(_ el: AXUIElement) -> String {
        (attr(el, kAXMenuItemMarkCharAttribute) as? String) ?? ""
    }

    private static func findNeteaseApp() -> NSRunningApplication? {
        NSRunningApplication.runningApplications(withBundleIdentifier: neteaseBundleID).first
    }

    private static func controlMenuItems(for pid: pid_t) -> [AXUIElement] {
        let axApp = AXUIElementCreateApplication(pid)
        guard let menuBarObj = attr(axApp, kAXMenuBarAttribute) else { return [] }
        let menuBar = menuBarObj as! AXUIElement
        for item in children(menuBar) {
            let t = title(item)
            if t == "控制" || t == "Controls" || t == "Control" {
                if let menu = children(item).first {
                    return children(menu)
                }
            }
        }
        return []
    }

    private static func findMenuItem(_ items: [AXUIElement], matching names: [String]) -> AXUIElement? {
        for item in items {
            let t = title(item)
            if names.contains(t) { return item }
        }
        return nil
    }

    private static func parseWindowTrack(_ pid: pid_t) -> (title: String, artist: String) {
        guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return ("", "")
        }
        for w in list {
            guard (w[kCGWindowOwnerPID as String] as? Int32) == pid else { continue }
            guard let raw = w[kCGWindowName as String] as? String else { continue }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed == "网易云音乐" || trimmed == "NeteaseMusic" || trimmed == "NetEase Cloud Music" {
                continue
            }
            if let range = trimmed.range(of: " - ") {
                let t = String(trimmed[..<range.lowerBound]).trimmingCharacters(in: .whitespaces)
                let a = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespaces)
                if !t.isEmpty { return (t, a) }
            }
            return (trimmed, "")
        }
        return ("", "")
    }

    static func inspect(audioRunning: Bool) -> AXState {
        var st = AXState()
        st.accessibility = AXIsProcessTrusted()
        guard let app = findNeteaseApp() else {
            return st
        }
        st.running = true
        st.pid = app.processIdentifier

        let track = parseWindowTrack(app.processIdentifier)
        st.title = track.title
        st.artist = track.artist

        if st.accessibility {
            let items = controlMenuItems(for: app.processIdentifier)
            if let first = items.first {
                let t = title(first)
                if t == "暂停" || t == "Pause" {
                    st.playState = "playing"
                } else if t == "播放" || t == "Play" {
                    st.playState = audioRunning ? "playing" : "paused"
                } else {
                    st.playState = audioRunning ? "playing" : "stopped"
                }
            } else {
                st.playState = audioRunning ? "playing" : "stopped"
            }

            if let likeItem = findMenuItem(items, matching: ["喜欢歌曲", "取消喜欢", "Like", "Unlike"]) {
                let t = title(likeItem)
                if t == "取消喜欢" || t == "Unlike" {
                    st.liked = true
                } else if !mark(likeItem).isEmpty {
                    st.liked = true
                }
            }

            if let shuffleItem = findMenuItem(items, matching: ["随机播放", "Shuffle"]), !mark(shuffleItem).isEmpty {
                st.mode = "shuffle"
            } else if let repeatItem = findMenuItem(items, matching: ["循环播放", "Repeat"]),
                      let subMenu = children(repeatItem).first {
                for sub in children(subMenu) {
                    if !mark(sub).isEmpty {
                        let name = title(sub)
                        if name == "关" || name == "Off" { st.mode = "off" }
                        else if name == "单曲" || name == "One" { st.mode = "one" }
                        else if name == "全部" || name == "All" { st.mode = "all" }
                    }
                }
            }
        } else {
            st.playState = audioRunning ? "playing" : "stopped"
        }
        return st
    }

    static func perform(_ action: String) -> (ok: Bool, error: String?, inferredMode: String?) {
        guard let app = findNeteaseApp() else {
            return (false, "未检测到正在运行的网易云音乐客户端", nil)
        }
        guard AXIsProcessTrusted() else {
            return (false, "需要在“系统设置 → 隐私与安全性 → 辅助功能”中授权后才能控制网易云播放", nil)
        }
        let items = controlMenuItems(for: app.processIdentifier)
        guard !items.isEmpty else {
            return (false, "未能读取网易云音乐“控制”菜单", nil)
        }

        func press(_ el: AXUIElement) -> (Bool, String?) {
            let err = AXUIElementPerformAction(el, kAXPressAction as CFString)
            if err == .success { return (true, nil) }
            return (false, "执行网易云菜单控制失败（AXError \(err.rawValue)）")
        }

        switch action {
        case "pause":
            if let el = findMenuItem(items, matching: ["暂停", "Pause"]) {
                let (ok, err) = press(el)
                return (ok, err, nil)
            }
            return (true, nil, nil) // Already paused
        case "resume":
            if let el = findMenuItem(items, matching: ["播放", "Play"]) {
                let (ok, err) = press(el)
                return (ok, err, nil)
            }
            return (true, nil, nil) // Already playing
        case "toggle":
            if let el = findMenuItem(items, matching: ["暂停", "播放", "Pause", "Play"]) {
                let (ok, err) = press(el)
                return (ok, err, nil)
            }
            return (false, "未找到播放/暂停菜单项", nil)
        case "next":
            guard let el = findMenuItem(items, matching: ["下一个", "下一首", "Next"]) else {
                return (false, "未找到“下一个”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "previous":
            guard let el = findMenuItem(items, matching: ["上一个", "上一首", "Previous"]) else {
                return (false, "未找到“上一个”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "like":
            guard let el = findMenuItem(items, matching: ["喜欢歌曲", "取消喜欢", "Like", "Unlike"]) else {
                return (false, "未找到“喜欢歌曲”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "volumeUp":
            guard let el = findMenuItem(items, matching: ["升高音量", "Increase Volume", "Volume Up"]) else {
                return (false, "未找到“升高音量”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "volumeDown":
            guard let el = findMenuItem(items, matching: ["降低音量", "Decrease Volume", "Volume Down"]) else {
                return (false, "未找到“降低音量”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "toggleLyrics":
            guard let el = findMenuItem(items, matching: ["打开/关闭歌词", "Show/Hide Lyrics", "Lyrics"]) else {
                return (false, "未找到“打开/关闭歌词”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, nil)
        case "shuffleOn", "shuffleOff":
            guard let el = findMenuItem(items, matching: ["随机播放", "Shuffle"]) else {
                return (false, "未找到“随机播放”菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, action == "shuffleOn" ? "shuffle" : "all")
        case "repeatOff", "repeatOne", "repeatAll":
            guard let repeatItem = findMenuItem(items, matching: ["循环播放", "Repeat"]),
                  let subMenu = children(repeatItem).first else {
                return (false, "未找到“循环播放”子菜单", nil)
            }
            let subItems = children(subMenu)
            let targets: [String]
            let inferred: String
            switch action {
            case "repeatOff": targets = ["关", "Off"]; inferred = "off"
            case "repeatOne": targets = ["单曲", "One"]; inferred = "one"
            default: targets = ["全部", "All"]; inferred = "all"
            }
            guard let el = findMenuItem(subItems, matching: targets) else {
                return (false, "未找到对应的循环模式菜单项", nil)
            }
            let (ok, err) = press(el)
            return (ok, err, ok ? inferred : nil)
        default:
            return (false, "macOS 适配器暂不支持操作：\(action)", nil)
        }
    }
}

// MARK: - CoreAudio Process Tap Engine (macOS 14.2+)

private struct ProcessAudioInfo {
    var objectIDs: [AudioObjectID] = []
    var anyRunningOutput: Bool = false
}

private func findNeteaseAudioObjects() -> ProcessAudioInfo {
    var info = ProcessAudioInfo()
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr,
          size > 0 else {
        return info
    }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var ids = [AudioObjectID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &ids) == noErr else {
        return info
    }

    let runningPIDs = Set(
        NSRunningApplication.runningApplications(withBundleIdentifier: neteaseBundleID)
            .map { $0.processIdentifier }
    )

    for id in ids {
        var pid: pid_t = 0
        var pidSize = UInt32(MemoryLayout<pid_t>.size)
        var pidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectGetPropertyData(id, &pidAddr, 0, nil, &pidSize, &pid)

        var bundleRef: Unmanaged<CFString>?
        var bundleSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var bundleAddr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let bundleStatus = AudioObjectGetPropertyData(id, &bundleAddr, 0, nil, &bundleSize, &bundleRef)
        let bundle = bundleStatus == noErr ? (bundleRef?.takeRetainedValue() as String? ?? "") : ""

        let matched = bundle == neteaseBundleID
            || bundle.hasPrefix(neteaseBundleID + ".")
            || (pid > 0 && runningPIDs.contains(pid))
        if matched {
            info.objectIDs.append(id)
            var running: UInt32 = 0
            var rSize = UInt32(MemoryLayout<UInt32>.size)
            var rAddr = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyIsRunningOutput,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            if AudioObjectGetPropertyData(id, &rAddr, 0, nil, &rSize, &running) == noErr && running != 0 {
                info.anyRunningOutput = true
            }
        }
    }
    return info
}

private struct QueuedAudioBlock {
    let stream: Int
    let pts: UInt64
    let frames: UInt32
    let sampleRate: Int
    let channels: Int
    let data: Data
}

@available(macOS 14.2, *)
private final class ProcessTapCapture: @unchecked Sendable {
    private let writer: FramedWriter
    private let stateLock = NSLock()
    private let ioQueue = DispatchQueue(label: "com.b5software.jap.bridge.tap.io", qos: .userInteractive)
    private let pumpQueue = DispatchQueue(label: "com.b5software.jap.bridge.tap.pump", qos: .userInitiated)

    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var tappedObjects: [AudioObjectID] = []

    private(set) var active = false
    private(set) var muteOriginal = true
    private(set) var sampleRate: Int = 48000
    private(set) var channels: Int = 2
    private(set) var capturedBytes: UInt64 = 0
    private(set) var audioPackets: UInt64 = 0
    private(set) var lastPeak: Float = 0

    private var streamGeneration: Int = 0
    private var nextPTS: UInt64 = 0
    private var paused = false
    private var pending: [QueuedAudioBlock] = []
    private var pendingBytes: Int = 0
    private var pumping = false

    init(writer: FramedWriter) {
        self.writer = writer
    }

    func setPaused(_ value: Bool) {
        stateLock.lock()
        let changed = (paused != value)
        paused = value
        if changed {
            pending.removeAll(keepingCapacity: true)
            pendingBytes = 0
            if !value {
                streamGeneration += 1
                nextPTS = 0
            }
        }
        stateLock.unlock()
    }

    func resetStream() {
        stateLock.lock()
        pending.removeAll(keepingCapacity: true)
        pendingBytes = 0
        streamGeneration += 1
        nextPTS = 0
        stateLock.unlock()
    }

    func start(objectIDs: [AudioObjectID], muteOriginal: Bool) throws {
        stop()
        guard !objectIDs.isEmpty else {
            throw NSError(domain: "JAPBridge", code: 1, userInfo: [NSLocalizedDescriptionKey: "未找到网易云音乐的 CoreAudio 进程对象，请先在网易云开始播放"])
        }

        let desc = CATapDescription(stereoMixdownOfProcesses: objectIDs)
        desc.name = "Just A Player NetEase Bridge"
        desc.isPrivate = true
        desc.muteBehavior = muteOriginal ? .mutedWhenTapped : .unmuted

        var newTapID: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(desc, &newTapID)
        guard tapStatus == noErr, newTapID != kAudioObjectUnknown else {
            let hint = tapStatus == 2003329396 || tapStatus == -50
                ? "请检查 macOS“系统设置 → 隐私与安全性 → 录屏与系统录音 → 仅系统音频录制”权限"
                : "OSStatus \(tapStatus)"
            throw NSError(domain: "JAPBridge", code: Int(tapStatus), userInfo: [NSLocalizedDescriptionKey: "创建 CoreAudio Process Tap 失败（\(hint)）"])
        }

        // Query tap stream format
        var tapFormat = AudioStreamBasicDescription()
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let fmtStatus = AudioObjectGetPropertyData(newTapID, &fmtAddr, 0, nil, &fmtSize, &tapFormat)
        let rate = (fmtStatus == noErr && tapFormat.mSampleRate >= 8000) ? Int(tapFormat.mSampleRate.rounded()) : 48000
        let ch = (fmtStatus == noErr && tapFormat.mChannelsPerFrame >= 1 && tapFormat.mChannelsPerFrame <= 8) ? Int(tapFormat.mChannelsPerFrame) : 2

        // Query tap UID
        var uidRef: Unmanaged<CFString>?
        var uidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var uidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        guard AudioObjectGetPropertyData(newTapID, &uidAddr, 0, nil, &uidSize, &uidRef) == noErr,
              let tapUID = uidRef?.takeRetainedValue() as String? else {
            AudioHardwareDestroyProcessTap(newTapID)
            throw NSError(domain: "JAPBridge", code: 2, userInfo: [NSLocalizedDescriptionKey: "无法读取 CoreAudio Process Tap UID"])
        }

        let aggregateDict: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Just A Player NetEase Tap",
            kAudioAggregateDeviceUIDKey: "com.b5software.jap.netease.tap.\(UUID().uuidString)",
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [
                [
                    kAudioSubTapUIDKey: tapUID,
                    kAudioSubTapDriftCompensationKey: true
                ]
            ]
        ]

        var newAggID: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggregateDict as CFDictionary, &newAggID)
        guard aggStatus == noErr, newAggID != kAudioObjectUnknown else {
            AudioHardwareDestroyProcessTap(newTapID)
            throw NSError(domain: "JAPBridge", code: Int(aggStatus), userInfo: [NSLocalizedDescriptionKey: "创建 CoreAudio 聚合捕获设备失败（OSStatus \(aggStatus)）"])
        }

        // Verify nominal sample rate on the aggregate device
        var nominalRate: Float64 = Double(rate)
        var nrSize = UInt32(MemoryLayout<Float64>.size)
        var nrAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(newAggID, &nrAddr, 0, nil, &nrSize, &nominalRate) == noErr,
           nominalRate >= 8000, nominalRate <= 768000 {
            // Keep nominalRate as authoritative sample rate
        } else {
            nominalRate = Double(rate)
        }
        let finalRate = Int(nominalRate.rounded())

        stateLock.lock()
        self.tapID = newTapID
        self.aggregateID = newAggID
        self.tappedObjects = objectIDs
        self.muteOriginal = muteOriginal
        self.sampleRate = finalRate
        self.channels = ch
        self.streamGeneration += 1
        self.nextPTS = 0
        self.paused = false
        self.pending.removeAll(keepingCapacity: true)
        self.pendingBytes = 0
        self.active = true
        stateLock.unlock()

        var newProcID: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&newProcID, newAggID, ioQueue) { [weak self] _, inInputData, _, _, _ in
            self?.handleAudioInput(inInputData)
        }
        guard ioStatus == noErr, let procID = newProcID else {
            stop()
            throw NSError(domain: "JAPBridge", code: Int(ioStatus), userInfo: [NSLocalizedDescriptionKey: "注册 CoreAudio 采集回调失败（OSStatus \(ioStatus)）"])
        }

        stateLock.lock()
        self.ioProcID = procID
        stateLock.unlock()

        let startStatus = AudioDeviceStart(newAggID, procID)
        guard startStatus == noErr else {
            stop()
            throw NSError(domain: "JAPBridge", code: Int(startStatus), userInfo: [NSLocalizedDescriptionKey: "启动 CoreAudio Process Tap 采集失败（OSStatus \(startStatus)）"])
        }
    }

    func matchesObjects(_ objectIDs: [AudioObjectID]) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return active && Set(tappedObjects) == Set(objectIDs)
    }

    func checkNominalRateChanged() -> Bool {
        stateLock.lock()
        let agg = aggregateID
        let currentRate = sampleRate
        let isActive = active
        stateLock.unlock()
        guard isActive, agg != kAudioObjectUnknown else { return false }
        var nominalRate: Float64 = 0
        var nrSize = UInt32(MemoryLayout<Float64>.size)
        var nrAddr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        if AudioObjectGetPropertyData(agg, &nrAddr, 0, nil, &nrSize, &nominalRate) == noErr,
           nominalRate >= 8000, nominalRate <= 768000 {
            let newRate = Int(nominalRate.rounded())
            if newRate != currentRate {
                stateLock.lock()
                sampleRate = newRate
                streamGeneration += 1
                nextPTS = 0
                pending.removeAll(keepingCapacity: true)
                pendingBytes = 0
                stateLock.unlock()
                return true
            }
        }
        return false
    }

    func stop() {
        stateLock.lock()
        let oldAgg = aggregateID
        let oldTap = tapID
        let oldProc = ioProcID
        active = false
        aggregateID = kAudioObjectUnknown
        tapID = kAudioObjectUnknown
        ioProcID = nil
        tappedObjects = []
        pending.removeAll(keepingCapacity: false)
        pendingBytes = 0
        lastPeak = 0
        stateLock.unlock()

        if oldAgg != kAudioObjectUnknown, let proc = oldProc {
            AudioDeviceStop(oldAgg, proc)
            AudioDeviceDestroyIOProcID(oldAgg, proc)
        }
        if oldAgg != kAudioObjectUnknown {
            AudioHardwareDestroyAggregateDevice(oldAgg)
        }
        if oldTap != kAudioObjectUnknown {
            AudioHardwareDestroyProcessTap(oldTap)
        }
    }

    private func handleAudioInput(_ inInputData: UnsafePointer<AudioBufferList>) {
        let buffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
        guard !buffers.isEmpty else { return }

        var interleaved: [Float] = []
        var frameCount = 0
        var outChannels = 0
        var peak: Float = 0

        if buffers.count == 1 {
            let buf = buffers[0]
            guard let mData = buf.mData, buf.mDataByteSize > 0 else { return }
            outChannels = max(1, Int(buf.mNumberChannels))
            let sampleCount = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            frameCount = sampleCount / outChannels
            guard frameCount > 0 else { return }
            let src = mData.assumingMemoryBound(to: Float.self)
            interleaved = [Float](repeating: 0, count: frameCount * outChannels)
            for i in 0..<(frameCount * outChannels) {
                let s = src[i]
                let clean = s.isFinite ? s : 0
                interleaved[i] = clean
                let a = abs(clean)
                if a > peak { peak = a }
            }
        } else {
            // Non-interleaved / planar buffers: interleave into [L0, R0, L1, R1, ...]
            outChannels = buffers.count
            guard let firstData = buffers[0].mData, buffers[0].mDataByteSize > 0 else { return }
            _ = firstData
            frameCount = Int(buffers[0].mDataByteSize) / MemoryLayout<Float>.size
            guard frameCount > 0 else { return }
            interleaved = [Float](repeating: 0, count: frameCount * outChannels)
            for ch in 0..<outChannels {
                guard let mData = buffers[ch].mData else { continue }
                let chSamples = min(frameCount, Int(buffers[ch].mDataByteSize) / MemoryLayout<Float>.size)
                let src = mData.assumingMemoryBound(to: Float.self)
                for f in 0..<chSamples {
                    let s = src[f]
                    let clean = s.isFinite ? s : 0
                    interleaved[f * outChannels + ch] = clean
                    let a = abs(clean)
                    if a > peak { peak = a }
                }
            }
        }

        let byteCount = interleaved.count * MemoryLayout<Float>.size
        guard byteCount > 0 else { return }
        let pcmData = interleaved.withUnsafeBufferPointer { ptr -> Data in
            Data(buffer: ptr)
        }

        stateLock.lock()
        lastPeak = peak
        if !active || paused {
            stateLock.unlock()
            return
        }
        if outChannels != channels {
            channels = outChannels
            streamGeneration += 1
            nextPTS = 0
            pending.removeAll(keepingCapacity: true)
            pendingBytes = 0
        }
        if pending.count >= maxQueuedBlocks || pendingBytes + byteCount > maxQueuedBytes {
            // Backpressure: drop oldest block and start a clean new stream generation
            pending.removeAll(keepingCapacity: true)
            pendingBytes = 0
            streamGeneration += 1
            nextPTS = 0
        }
        let block = QueuedAudioBlock(
            stream: streamGeneration,
            pts: nextPTS,
            frames: UInt32(frameCount),
            sampleRate: sampleRate,
            channels: channels,
            data: pcmData
        )
        nextPTS += UInt64(frameCount)
        capturedBytes += UInt64(byteCount)
        audioPackets += 1
        pending.append(block)
        pendingBytes += byteCount
        let shouldSchedule = !pumping
        if shouldSchedule { pumping = true }
        stateLock.unlock()

        if shouldSchedule {
            pumpQueue.async { [weak self] in
                self?.drainPending()
            }
        }
    }

    private func drainPending() {
        while true {
            stateLock.lock()
            if pending.isEmpty {
                pumping = false
                stateLock.unlock()
                return
            }
            let batch = pending
            pending.removeAll(keepingCapacity: true)
            pendingBytes = 0
            stateLock.unlock()

            for block in batch {
                writer.send([
                    "event": "audio",
                    "stream": block.stream,
                    "pts": String(block.pts),
                    "frames": block.frames,
                    "sampleRate": block.sampleRate,
                    "channels": block.channels
                ], data: block.data)
            }
        }
    }
}

// MARK: - Main Controller

private final class BridgeController: @unchecked Sendable {
    private let writer = FramedWriter()
    private let controlQueue = DispatchQueue(label: "com.b5software.jap.bridge.control")
    private var tap: AnyObject? // ProcessTapCapture on macOS 14.2+
    private var wantTap = false
    private var wantMuteOriginal = true
    private var trackedMode = "all"
    private var pollTimer: DispatchSourceTimer?
    private var shuttingDown = false

    func run() {
        if #available(macOS 14.2, *) {
            tap = ProcessTapCapture(writer: writer)
        }
        let ax = MenuControl.inspect(audioRunning: findNeteaseAudioObjects().anyRunningOutput)
        writer.send([
            "event": "ready",
            "macosTapSupported": ProcessInfo.processInfo.isOperatingSystemAtLeast(
                OperatingSystemVersion(majorVersion: 14, minorVersion: 2, patchVersion: 0)
            ),
            "running": ax.running,
            "pid": ax.pid,
            "accessibility": ax.accessibility
        ])

        let timer = DispatchSource.makeTimerSource(queue: controlQueue)
        timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(500))
        timer.setEventHandler { [weak self] in
            self?.tick()
        }
        timer.resume()
        pollTimer = timer

        // Read newline-delimited JSON commands from stdin on a background thread
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                if line.isEmpty { continue }
                self?.controlQueue.async {
                    self?.handleLine(line)
                }
            }
            self?.controlQueue.async {
                self?.shutdown()
            }
        }

        dispatchMain()
    }

    private func tick() {
        if shuttingDown { return }
        let audioInfo = findNeteaseAudioObjects()
        let ax = MenuControl.inspect(audioRunning: audioInfo.anyRunningOutput)

        var tapping = false
        var mutedOriginal = wantMuteOriginal
        var rate = 48000
        var ch = 2
        var bytes: UInt64 = 0
        var packets: UInt64 = 0
        var peak: Float = 0

        if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
            _ = capture.checkNominalRateChanged()
            if wantTap && !audioInfo.objectIDs.isEmpty && !capture.matchesObjects(audioInfo.objectIDs) {
                do {
                    try capture.start(objectIDs: audioInfo.objectIDs, muteOriginal: wantMuteOriginal)
                } catch {
                    wantTap = false
                    writer.send(["event": "error", "message": error.localizedDescription])
                }
            } else if wantTap && audioInfo.objectIDs.isEmpty && capture.active {
                capture.stop()
            }
            tapping = capture.active
            mutedOriginal = capture.muteOriginal
            rate = capture.sampleRate
            ch = capture.channels
            bytes = capture.capturedBytes
            packets = capture.audioPackets
            peak = capture.lastPeak
        }

        if let detectedMode = ax.mode {
            trackedMode = detectedMode
        }

        var payload: [String: Any] = [
            "event": "snapshot",
            "running": ax.running,
            "pid": ax.pid,
            "accessibility": ax.accessibility,
            "state": ax.playState,
            "audioActive": audioInfo.anyRunningOutput || peak > 0.0001,
            "audioObjects": audioInfo.objectIDs.count,
            "tapping": tapping,
            "wantTap": wantTap,
            "muteOriginal": mutedOriginal,
            "sampleRate": rate,
            "channels": ch,
            "capturedBytes": String(bytes),
            "audioPackets": packets,
            "mode": trackedMode,
            "title": ax.title,
            "artist": ax.artist
        ]
        if let liked = ax.liked {
            payload["liked"] = liked
        }
        writer.send(payload)
    }

    private func handleLine(_ line: String) {
        if shuttingDown { return }
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = obj["action"] as? String else {
            return
        }
        let id = obj["id"] as? Int ?? 0

        func ack(_ ok: Bool, error: String? = nil) {
            var payload: [String: Any] = ["event": "ack", "id": id, "ok": ok]
            if let error { payload["error"] = error }
            writer.send(payload)
        }

        switch action {
        case "shutdown":
            ack(true)
            shutdown()
        case "status":
            ack(true)
            tick()
        case "startTap":
            guard #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture else {
                ack(false, error: "CoreAudio Process Tap 需要 macOS 14.2 或更高版本")
                return
            }
            let mute = (obj["muteOriginal"] as? Bool) ?? true
            wantTap = true
            wantMuteOriginal = mute
            let info = findNeteaseAudioObjects()
            if info.objectIDs.isEmpty {
                // NetEase hasn't opened an audio client yet; stay armed and auto-attach on tick()
                ack(true)
                tick()
                return
            }
            do {
                try capture.start(objectIDs: info.objectIDs, muteOriginal: mute)
                ack(true)
                tick()
            } catch {
                wantTap = false
                ack(false, error: error.localizedDescription)
                tick()
            }
        case "stopTap":
            wantTap = false
            if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
                capture.stop()
            }
            ack(true)
            tick()
        case "setMuteOriginal":
            let mute = (obj["muteOriginal"] as? Bool) ?? true
            wantMuteOriginal = mute
            if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture, capture.active {
                let info = findNeteaseAudioObjects()
                if !info.objectIDs.isEmpty {
                    do {
                        try capture.start(objectIDs: info.objectIDs, muteOriginal: mute)
                    } catch {
                        ack(false, error: error.localizedDescription)
                        return
                    }
                }
            }
            ack(true)
            tick()
        case "pauseCapture":
            if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
                capture.setPaused(true)
            }
            ack(true)
        case "resumeCapture":
            if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
                capture.setPaused(false)
            }
            ack(true)
        case "resetStream":
            if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
                capture.resetStream()
            }
            ack(true)
        default:
            let result = MenuControl.perform(action)
            if let mode = result.inferredMode {
                trackedMode = mode
            }
            ack(result.ok, error: result.error)
            if result.ok {
                // Give NetEase a brief moment to update its menu state, then push fresh snapshot
                controlQueue.asyncAfter(deadline: .now() + .milliseconds(120)) { [weak self] in
                    self?.tick()
                }
            }
        }
    }

    private func shutdown() {
        if shuttingDown { return }
        shuttingDown = true
        pollTimer?.cancel()
        pollTimer = nil
        wantTap = false
        if #available(macOS 14.2, *), let capture = tap as? ProcessTapCapture {
            capture.stop()
        }
        writer.flushAndClose()
        exit(0)
    }
}

signal(SIGPIPE, SIG_IGN)
private let bridgeController = BridgeController()
bridgeController.run()
