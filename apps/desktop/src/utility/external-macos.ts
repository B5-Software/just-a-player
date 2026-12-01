import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { ExternalAction, ExternalPlayerState, ExternalSnapshot } from '../shared/external-player'
import type { Event } from '../shared/protocol/Event'
import type { TrackInfo } from '../shared/protocol/TrackInfo'

export interface LiveEngine {
  send(command: string): void
  openLive(config: string): void
  pushLive(pts: number, frames: number, data: Buffer): void
  closeLive(): void
}

interface BridgeSnapshot {
  event: 'snapshot'
  running: boolean
  pid: number
  accessibility: boolean
  state: 'playing' | 'paused' | 'stopped'
  audioActive: boolean
  audioObjects: number
  tapping: boolean
  wantTap: boolean
  muteOriginal: boolean
  sampleRate: number
  channels: number
  capturedBytes: string
  audioPackets: number
  mode?: 'off' | 'all' | 'one' | 'shuffle' | 'fm' | 'ai'
  liked?: boolean
  title?: string
  artist?: string
}

interface BridgeAudioPacket {
  event: 'audio'
  stream: number
  pts: string
  frames: number
  sampleRate: number
  channels: number
}

interface BridgeReady {
  event: 'ready'
  macosTapSupported: boolean
  running: boolean
  pid: number
  accessibility: boolean
}

interface BridgeAck {
  event: 'ack'
  id: number
  ok: boolean
  error?: string
}

const TRACK_PATH = 'external://netease/macos'
const MAX_JSON_BYTES = 1024 * 1024
const MAX_DATA_BYTES = 8 * 1024 * 1024

const EMPTY = (): ExternalPlayerState => ({
  source: 'macos-tap',
  phase: 'disconnected',
  message: '',
  snapshot: null,
  path: null,
  cover: null,
  audioPackets: 0,
  nullBytes: '0',
})

/**
 * macOS NetEase Cloud Music adapter backed by Apple's documented
 * CoreAudio Process Taps (macOS 14.2+) and Accessibility menu controls.
 */
export class MacExternalPlayer {
  private state: ExternalPlayerState = EMPTY()
  private child: ChildProcessByStdio<Writable, Readable, Readable> | null = null
  private buffer: Buffer = Buffer.alloc(0)
  private closing = false
  private disconnecting: Promise<void> | null = null
  private nextId = 1
  private readonly pending = new Map<number, { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()

  private streamKey = ''
  private nextFrame = 0
  private engineStopped = true
  private readonly stopWaiters = new Set<() => void>()
  private muteOriginal = true
  private capturePaused = false
  private lastNativeState: '' | 'playing' | 'paused' | 'stopped' = ''
  private lastTitle = ''
  private lastArtist = ''
  private stderrTail = ''
  private recoveringStream = false

  private readonly engine: LiveEngine
  private readonly bridgePath: string
  private readonly publish: (state: ExternalPlayerState) => void

  constructor(
    engine: LiveEngine,
    bridgePath: string,
    publish: (state: ExternalPlayerState) => void
  ) {
    this.engine = engine
    this.bridgePath = bridgePath
    this.publish = publish
  }

  get connected(): boolean {
    return !!this.child && !this.closing && this.state.phase !== 'disconnected' && this.state.phase !== 'error'
  }

  get routing(): boolean {
    return this.state.phase === 'routing'
  }

  get ownsTransport(): boolean {
    return this.routing
  }

  snapshot(): ExternalPlayerState {
    return this.state
  }

  engineEvent(event: Event): void {
    if (event.type === 'state') {
      this.engineStopped = event.state === 'stopped'
      if (this.engineStopped) {
        for (const done of [...this.stopWaiters]) done()
      }
    }
    if (event.type === 'bufferReset' && event.automatic && this.routing && !this.closing && !this.capturePaused) {
      void this.resetLiveStream()
    }
    if (
      event.type === 'error' &&
      this.routing &&
      !this.closing &&
      /输出设备中断|output device|live input|实时流.*(?:错误|失败)/i.test(event.message)
    ) {
      void this.fail(event.message)
    }
  }

  private update(patch: Partial<ExternalPlayerState>): void {
    this.state = { ...this.state, ...patch, source: 'macos-tap' }
    this.publish({ ...this.state, cover: 'cover' in patch ? this.state.cover : undefined })
  }

  private async stopRust(): Promise<void> {
    this.engine.closeLive()
    this.streamKey = ''
    this.nextFrame = 0
    if (this.engineStopped) {
      this.engine.send(JSON.stringify({ type: 'stop' }))
      return
    }
    await new Promise<void>(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        this.stopWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(() => {
        this.stopWaiters.delete(done)
        resolve()
      }, 1500)
      this.stopWaiters.add(done)
      this.engine.send(JSON.stringify({ type: 'stop' }))
    })
  }

  private sendCommand(action: string, extra: Record<string, unknown> = {}): Promise<void> {
    if (!this.child || this.child.killed || !this.child.stdin.writable) {
      return Promise.reject(new Error('macOS 网易云连接尚未建立'))
    }
    const id = this.nextId++
    const line = JSON.stringify({ id, action, ...extra }) + '\n'
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`网易云控制指令 ${action} 响应超时`))
      }, 6000)
      this.pending.set(id, { resolve, reject, timer })
      this.child!.stdin.write(line, err => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  private async resetLiveStream(): Promise<void> {
    if (!this.connected || this.closing || this.recoveringStream) return
    this.recoveringStream = true
    try {
      this.engine.closeLive()
      this.streamKey = ''
      this.nextFrame = 0
      await this.sendCommand('resetStream')
    } catch {
      // Ignore transient reset errors during teardown.
    } finally {
      this.recoveringStream = false
    }
  }

  async action(action: ExternalAction, _positionMs?: number, _force = false): Promise<ExternalPlayerState> {
    if (action === 'status') return this.state
    if (action === 'connect' || action === 'connectSystem') {
      await this.connect()
      return this.state
    }
    if (action === 'disconnect') {
      await this.disconnect()
      return this.state
    }
    if (!this.connected) throw new Error('外部播放器未连接')

    if (action === 'route') {
      this.capturePaused = false
      await this.stopRust()
      await this.sendCommand('startTap', { muteOriginal: this.muteOriginal })
      return this.state
    }
    if (action === 'unroute') {
      this.capturePaused = false
      await this.sendCommand('stopTap')
      await this.stopRust()
      this.update({ phase: 'ready', path: null, message: '已停止音频接管，网易云已恢复直接输出' })
      return this.state
    }
    if (action === 'muteOriginalOn' || action === 'muteOriginalOff') {
      this.muteOriginal = action === 'muteOriginalOn'
      await this.sendCommand('setMuteOriginal', { muteOriginal: this.muteOriginal })
      this.update({
        message: this.muteOriginal
          ? '已静音网易云原输出，由 Just A Player 独占出声'
          : '已取消静音网易云原输出（监听模式）',
      })
      return this.state
    }
    if (action === 'resetStream') {
      await this.resetLiveStream()
      return this.state
    }
    if (action === 'seek' || action === 'playIndex') {
      throw new Error('macOS CoreAudio 实时流模式暂不支持拖动进度或队列点播')
    }
    if (action === 'pause') {
      this.capturePaused = true
      this.engine.send(JSON.stringify({ type: 'pause' }))
      await this.sendCommand('pauseCapture').catch(() => {})
      await this.sendCommand('pause')
      return this.state
    }
    if (action === 'resume') {
      this.capturePaused = false
      this.engine.closeLive()
      this.streamKey = ''
      this.nextFrame = 0
      await this.sendCommand('resumeCapture').catch(() => {})
      await this.sendCommand('resume')
      return this.state
    }
    if (
      action === 'next' ||
      action === 'previous' ||
      action === 'repeatOff' ||
      action === 'repeatAll' ||
      action === 'repeatOne' ||
      action === 'shuffleOn' ||
      action === 'shuffleOff' ||
      action === 'like' ||
      action === 'volumeUp' ||
      action === 'volumeDown' ||
      action === 'toggleLyrics'
    ) {
      await this.sendCommand(action)
      return this.state
    }
    throw new Error(`macOS 适配器暂不支持操作：${action}`)
  }

  private async connect(): Promise<void> {
    if (this.disconnecting) await this.disconnecting
    if (this.connected || this.state.phase === 'connecting') return
    if (process.platform !== 'darwin') throw new Error('macOS 网易云适配器仅在 macOS 可用')
    if (!existsSync(this.bridgePath)) {
      throw new Error('缺少 macOS CoreAudio Process Tap 桥接程序，请先构建播放器')
    }

    this.closing = false
    this.stderrTail = ''
    this.buffer = Buffer.alloc(0)
    this.streamKey = ''
    this.nextFrame = 0
    this.capturePaused = false
    this.lastNativeState = ''
    this.lastTitle = ''
    this.lastArtist = ''
    this.update({ ...EMPTY(), phase: 'connecting', message: '正在连接 macOS 网易云音乐…' })

    try {
      const child = spawn(this.bridgePath, [], {
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      this.child = child

      const readyPromise = new Promise<BridgeReady>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('macOS 网易云桥接进程启动超时')), 8000)
        const onExit = (code: number | null, signal: string | null): void => {
          clearTimeout(timer)
          reject(new Error(`macOS 桥接进程意外退出（${signal ?? code ?? 'unknown'}）${this.stderrTail ? `：${this.stderrTail}` : ''}`))
        }
        child.once('exit', onExit)
        child.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
        this.onReadyCallback = ready => {
          clearTimeout(timer)
          child.off('exit', onExit)
          resolve(ready)
        }
      })

      child.stderr.on('data', (chunk: Buffer) => {
        this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-400).trim()
      })
      child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk))
      child.on('exit', (code, signal) => {
        if (this.child !== child) return
        this.child = null
        if (!this.closing) {
          void this.fail(`macOS 网易云桥接已断开（${signal ?? code ?? 'exit'}）`)
        }
      })

      const ready = await readyPromise
      if (!ready.macosTapSupported) {
        throw new Error('CoreAudio Process Tap 需要 macOS 14.2 或更高版本')
      }
      if (!ready.running) {
        throw new Error('未检测到正在运行的网易云音乐（com.netease.163music），请先打开网易云音乐')
      }

      // Start CoreAudio Process Tap immediately so audio flows straight into Just A Player's Rust engine.
      await this.stopRust()
      await this.sendCommand('startTap', { muteOriginal: this.muteOriginal })
      if (this.snapshot().phase === 'connecting') {
        this.update({
          phase: 'ready',
          message: '已连接网易云音乐；等待音频流（请在网易云开始播放）',
        })
      }
    } catch (error) {
      await this.disconnect()
      const message = error instanceof Error ? error.message : String(error)
      this.update({ ...EMPTY(), phase: 'error', message })
      throw error
    }
  }

  private onReadyCallback: ((ready: BridgeReady) => void) | null = null

  private onStdout(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (this.buffer.length >= 8) {
      const jsonLen = this.buffer.readUInt32LE(0)
      const dataLen = this.buffer.readUInt32LE(4)
      if (jsonLen > MAX_JSON_BYTES || dataLen > MAX_DATA_BYTES) {
        void this.fail('macOS 音频桥接数据超过内存预算')
        return
      }
      if (this.buffer.length < 8 + jsonLen + dataLen) return
      const jsonText = this.buffer.subarray(8, 8 + jsonLen).toString('utf8')
      const data = dataLen > 0 ? Buffer.from(this.buffer.subarray(8 + jsonLen, 8 + jsonLen + dataLen)) : Buffer.alloc(0)
      this.buffer = this.buffer.subarray(8 + jsonLen + dataLen)

      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(jsonText) as Record<string, unknown>
      } catch {
        continue
      }

      const event = payload.event
      if (event === 'ready') {
        const cb = this.onReadyCallback
        this.onReadyCallback = null
        cb?.(payload as unknown as BridgeReady)
      } else if (event === 'ack') {
        this.onAck(payload as unknown as BridgeAck)
      } else if (event === 'snapshot') {
        this.onSnapshot(payload as unknown as BridgeSnapshot)
      } else if (event === 'audio') {
        this.onAudio(payload as unknown as BridgeAudioPacket, data)
      } else if (event === 'error') {
        void this.fail(String(payload.message ?? 'macOS 网易云桥接发生错误'))
      }
    }
  }

  private onAck(ack: BridgeAck): void {
    const waiter = this.pending.get(ack.id)
    if (!waiter) return
    this.pending.delete(ack.id)
    clearTimeout(waiter.timer)
    if (ack.ok) waiter.resolve()
    else waiter.reject(new Error(ack.error || '网易云控制失败'))
  }

  private onSnapshot(s: BridgeSnapshot): void {
    if (this.closing) return
    if (!s.running) {
      void this.fail('网易云音乐已退出，已停止接管')
      return
    }

    const title = s.title?.trim() || '网易云音乐'
    const artist = s.artist?.trim() || 'macOS CoreAudio 实时流'
    const trackMetaChanged = title !== this.lastTitle || artist !== this.lastArtist
    this.lastTitle = title
    this.lastArtist = artist

    const snapshot: ExternalSnapshot = {
      found: true,
      acks: [],
      track: {
        id: 'macos-live',
        title,
        artist,
        album: 'NetEase Cloud Music',
        durationMs: 0,
        coverUrl: '',
      },
      state: s.state,
      positionMs: 0,
      positionValid: false,
      speed: s.state === 'playing' ? 1 : 0,
      mode: s.mode ?? 'all',
      lyrics: { trackId: '', type: '', offset: 0, lines: [], translation: [], romanization: [], yrc: '' },
      devices: null,
      deviceError: null,
    }

    const phase: ExternalPlayerState['phase'] = s.tapping ? 'routing' : 'ready'
    let message = this.state.message
    if (s.tapping) {
      const rateKhz = (s.sampleRate / 1000).toFixed(s.sampleRate % 1000 === 0 ? 0 : 1)
      message = s.muteOriginal
        ? `CoreAudio Process Tap 已接管（${rateKhz} kHz · 32-bit Float PCM）；原客户端已静音`
        : `CoreAudio Process Tap 监听中（${rateKhz} kHz · 32-bit Float PCM）`
    } else if (s.wantTap && s.audioObjects === 0) {
      message = '已连接网易云音乐；等待音频输出，请在网易云开始播放'
    }

    if (s.tapping && s.state !== this.lastNativeState) {
      if (s.state === 'paused' && !this.capturePaused) {
        this.capturePaused = true
        this.engine.send(JSON.stringify({ type: 'pause' }))
        void this.sendCommand('pauseCapture').catch(() => {})
      } else if (s.state === 'playing' && this.capturePaused) {
        this.capturePaused = false
        this.engine.closeLive()
        this.streamKey = ''
        this.nextFrame = 0
        void this.sendCommand('resumeCapture').catch(() => {})
      }
    }
    this.lastNativeState = s.state

    if (trackMetaChanged && this.streamKey && s.tapping && !this.capturePaused) {
      void this.resetLiveStream()
    }

    this.update({
      phase,
      message,
      snapshot,
      path: s.tapping ? TRACK_PATH : null,
      audioPackets: s.audioPackets,
      nullBytes: s.capturedBytes,
      controls: {
        play: s.accessibility,
        pause: s.accessibility,
        next: s.accessibility,
        previous: s.accessibility,
      },
      macos: {
        pid: s.pid,
        sampleRate: s.sampleRate,
        channels: s.channels,
        accessibility: s.accessibility,
        muteOriginal: s.muteOriginal,
        audioActive: s.audioActive,
        liked: s.liked,
      },
    })
  }

  private onAudio(packet: BridgeAudioPacket, data: Buffer): void {
    if (this.closing || this.capturePaused || !this.connected) return
    const pts = Number(packet.pts)
    if (!Number.isSafeInteger(pts) || pts < 0 || packet.frames <= 0) return

    const key = `${packet.stream}:${packet.sampleRate}:${packet.channels}`
    try {
      if (key !== this.streamKey || pts !== this.nextFrame) {
        const track: TrackInfo = {
          path: TRACK_PATH,
          codec: '网易云 / CoreAudio Process Tap · 32-bit Float PCM',
          format: {
            sampleRate: packet.sampleRate,
            channels: packet.channels,
            bits: 32,
            float: true,
          },
          durationMs: 0,
          lossless: false,
          bitrateKbps: null,
          title: this.lastTitle || '网易云音乐',
          artist: this.lastArtist || 'macOS CoreAudio 实时流',
          album: 'NetEase Cloud Music',
        }
        this.engine.openLive(
          JSON.stringify({
            track,
            encoding: { type: 'pcm', format: 'f32', planar: false },
            startFrame: pts,
            trimStartFrames: 0,
          })
        )
        this.engineStopped = false
        this.streamKey = key
        this.nextFrame = pts
        if (this.state.phase !== 'routing' || this.state.path !== TRACK_PATH) {
          this.update({ phase: 'routing', path: TRACK_PATH })
        }
      }

      this.engine.pushLive(pts, packet.frames, data)
      this.nextFrame = pts + packet.frames
      this.state = {
        ...this.state,
        audioPackets: this.state.audioPackets + 1,
      }
    } catch {
      void this.resetLiveStream()
    }
  }

  private async fail(message: string): Promise<void> {
    if (this.closing) return
    await this.disconnect()
    this.update({ ...EMPTY(), phase: 'error', message })
  }

  async disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting
    const closing = this.closeConnection()
    this.disconnecting = closing
    try {
      await closing
    } finally {
      if (this.disconnecting === closing) this.disconnecting = null
    }
  }

  private async closeConnection(): Promise<void> {
    this.closing = true
    this.onReadyCallback = null
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('外部播放器连接已关闭'))
    }
    this.pending.clear()

    const child = this.child
    this.child = null
    if (child) {
      try {
        if (child.stdin.writable) {
          child.stdin.write(JSON.stringify({ id: this.nextId++, action: 'shutdown' }) + '\n')
          child.stdin.end()
        }
      } catch {
        // Ignore broken pipe on teardown.
      }
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve()
          return
        }
        const timer = setTimeout(() => {
          try { child.kill('SIGTERM') } catch {}
          setTimeout(() => {
            try { child.kill('SIGKILL') } catch {}
            resolve()
          }, 400)
        }, 1200)
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }

    await this.stopRust()
    this.buffer = Buffer.alloc(0)
    this.capturePaused = false
    this.lastNativeState = ''
    this.lastTitle = ''
    this.lastArtist = ''
    this.recoveringStream = false
    this.update({ ...EMPTY(), message: '已断开连接，网易云音乐音频输出已恢复' })
    this.closing = false
  }
}
