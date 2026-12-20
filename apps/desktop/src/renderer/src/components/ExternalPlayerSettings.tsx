import { ui, useLocale } from '../i18n'
import { useEffect, useId, useRef, useState } from 'react'
import { SectionTitle, SettingRow, Toggle } from '../ui/controls'
import { useExternal, setExternalMode } from '../external/store'
import { engine } from '../engine/client'
import { usePlayer } from '../engine/store'
import {
  ArrowCounterClockwise,
  MusicNotes,
  Pause,
  Play,
  Quotes,
  Repeat,
  RepeatOnce,
  Shuffle,
  SkipBack,
  SkipForward,
  SpeakerHigh,
  Waveform,
} from '../icons'
import { formatTime } from '../lib/format'
import type { ExternalAction } from '@shared/external-player'
import { externalPosition } from '@shared/external-player'

export function ExternalPlayerSettings(): React.JSX.Element | null {
  useLocale()
  const state = useExternal()
  const [busy, setBusy] = useState(false)
  const [force, setForce] = useState(() => localStorage.getItem('jap.external.force') === '1')
  const routeHintId = useId()
  const system = state.source === 'system-media'
  const artwork = system ? state.cover : null
  const image = useRef<HTMLImageElement>(null)
  useEffect(() => {
    if (!artwork || !image.current) return
    const url = URL.createObjectURL(new Blob([artwork.data as BlobPart], { type: artwork.mime }))
    image.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [artwork])
  const platform = window.jap.platform
  if (platform !== 'win32' && platform !== 'darwin') return null
  const connected = state.phase === 'ready' || state.phase === 'routing'
  const run = async (action: ExternalAction): Promise<void> => {
    setBusy(true)
    try { await engine.external(action, undefined, force) }
    catch (error) { usePlayer.setState({ error: String(error) }) }
    finally { setBusy(false) }
  }

  if (platform === 'darwin') {
    const mac = state.macos
    const snap = state.snapshot
    const playing = snap?.state === 'playing'
    const PlayPause = playing ? Pause : Play
    const control = 'grid size-9 place-items-center rounded-xl bg-hover text-fg hover:bg-accent/15 disabled:opacity-40'
    const chip = 'inline-flex items-center gap-1.5 rounded-xl bg-hover px-3 py-1.5 text-xs text-fg hover:bg-accent/15 disabled:opacity-40'
    const mode = snap?.mode ?? 'all'
    const RepeatIcon = mode === 'one' ? RepeatOnce : Repeat
    const nextRepeat = mode === 'off' ? 'all' : mode === 'all' ? 'one' : 'off'
    const rateLabel = mac
      ? `${(mac.sampleRate / 1000).toFixed(mac.sampleRate % 1000 === 0 ? 0 : 1)} kHz · 32-bit Float · ${mac.channels}ch`
      : '等待音频流'
    const canControl = connected && (mac?.accessibility ?? false)
    return (
      ui(<section className="flex flex-col gap-4 rounded-2xl border border-line bg-hover/40 p-4">
        <SectionTitle>外部播放器 · 网易云音乐</SectionTitle>
        <SettingRow
          title="CoreAudio 进程音频直采"
          hint="使用 macOS CoreAudio Process Tap 直接捕获网易云音频流并交给本播放器 Rust 引擎（驱动 3D 视效、专业仪表、EQ 与目标 DAC）。"
        >
          <Toggle
            label="连接网易云音乐"
            checked={connected || state.phase === 'connecting'}
            disabled={busy}
            onChange={on => { void run(on ? 'connect' : 'disconnect') }}
          />
        </SettingRow>
        {connected && (
          <>
            <SettingRow
              title="静音网易云原输出"
              hint="开启后仅由 Just A Player 发声，断开连接或退出时由 CoreAudio 自动恢复网易云输出。"
            >
              <Toggle
                label="静音网易云原输出"
                checked={mac?.muteOriginal ?? true}
                disabled={busy}
                onChange={on => { void run(on ? 'muteOriginalOn' : 'muteOriginalOff') }}
              />
            </SettingRow>
            <div className="grid grid-cols-2 gap-3 rounded-xl bg-panel/60 p-3 text-xs">
              <div>
                <span className="text-fg-muted">实时流格式</span>
                <p className="mt-1 font-mono">{rateLabel}</p>
              </div>
              <div>
                <span className="text-fg-muted">信号状态</span>
                <p className="mt-1 inline-flex items-center gap-1.5">
                  <Waveform size={14} />
                  {state.phase === 'routing'
                    ? (mac?.audioActive ? '正在接收音频' : '已接管 · 静音待机')
                    : '已连接 · 未开启采集'}
                </p>
              </div>
              <div>
                <span className="text-fg-muted">接收音频包</span>
                <p className="mt-1 font-mono">{state.audioPackets.toLocaleString()}</p>
              </div>
              <div>
                <span className="text-fg-muted">已捕获 PCM</span>
                <p className="mt-1 font-mono">{(Number(state.nullBytes) / 1048576).toFixed(1)} MiB</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" className={control} aria-label="上一首" disabled={busy || !canControl} onClick={() => { void run('previous') }}><SkipBack size={17} /></button>
              <button type="button" className={control} aria-label={playing ? '暂停' : '播放'} disabled={busy || !canControl} onClick={() => { void run(playing ? 'pause' : 'resume') }}><PlayPause size={17} /></button>
              <button type="button" className={control} aria-label="下一首" disabled={busy || !canControl} onClick={() => { void run('next') }}><SkipForward size={17} /></button>
              <button type="button" className={control} aria-label="切换循环模式" disabled={busy || !canControl} onClick={() => setExternalMode(nextRepeat)}><RepeatIcon size={17} /></button>
              <button type="button" className={control} aria-label="随机播放" disabled={busy || !canControl} onClick={() => setExternalMode(mode === 'shuffle' ? 'all' : 'shuffle')}><Shuffle size={17} /></button>
              <button type="button" className={chip} disabled={busy || !canControl} onClick={() => { void run('like') }}>喜欢歌曲</button>
              <button type="button" className={chip} disabled={busy || !canControl} onClick={() => { void run('volumeDown') }}><SpeakerHigh size={14} /> -</button>
              <button type="button" className={chip} disabled={busy || !canControl} onClick={() => { void run('volumeUp') }}><SpeakerHigh size={14} /> +</button>
              <button type="button" className={chip} disabled={busy || !canControl} onClick={() => { void run('toggleLyrics') }}><Quotes size={14} /> 桌面歌词</button>
              {state.phase === 'routing' ? (
                <>
                  <button type="button" className={chip} disabled={busy} onClick={() => { void run('resetStream') }}><ArrowCounterClockwise size={14} /> 重置流</button>
                  <button type="button" className={chip} disabled={busy} onClick={() => { void run('unroute') }}>暂停接管</button>
                </>
              ) : (
                <button type="button" className="rounded-xl bg-accent px-3 py-1.5 text-xs text-on-accent disabled:opacity-50" disabled={busy} onClick={() => { void run('route') }}>开始接管音频</button>
              )}
            </div>
            {mac && !mac.accessibility && (
              <p className="text-[11px] leading-relaxed text-fg-muted">
                如需通过本界面控制网易云的播放/切歌/喜欢/歌词，请在 macOS“系统设置 → 隐私与安全性 → 辅助功能”中授权 Just A Player。
              </p>
            )}
            <p className="text-[11px] leading-relaxed text-fg-muted">
              macOS 网易云客户端受系统沙盒与 Hardened Runtime 保护；本模式通过公开的 CoreAudio Process Tap 获取进程 PCM 流，属于数字直采而非解码前原始 FLAC 拦截（非 bit-perfect）。
            </p>
          </>
        )}
        {state.message && <p role="status" className="text-xs leading-relaxed text-accent-text">{state.message}</p>}
      </section>)
    )
  }

  const media = system ? state.snapshot : null
  const playing = media?.state === 'playing'
  const PlayPause = playing ? Pause : Play
  const control = 'grid size-9 place-items-center rounded-xl bg-hover text-fg hover:bg-accent/15 disabled:opacity-40'
  const routeHint = state.snapshot?.deviceError
    ? '暂时无法读取客户端输出设备。'
    : !state.snapshot?.devices || state.snapshot.devicesReadId === 0
      ? '正在等待客户端返回输出设备列表。'
      : externalPosition(state.snapshot) === undefined
        ? '客户端播放进度暂不可用，请稍后重试'
        : ''
  return (
    ui(<section className="flex flex-col gap-4 rounded-2xl border border-line bg-hover/40 p-4">
      <SectionTitle>外部播放器 · 网易云音乐</SectionTitle>
      <SettingRow title="系统媒体同步" hint="通过 Windows 同步播放详情和控制，音频由网易云播放。">
        <Toggle label="系统媒体同步" checked={system} disabled={busy || state.phase === 'connecting' || (connected && !system)} onChange={on => { void run(on ? 'connectSystem' : 'disconnect') }} />
      </SettingRow>
      {media && <div className="grid gap-3 rounded-xl bg-panel/60 p-3">
        <div className="flex min-w-0 items-center gap-3">
          {artwork ? <img ref={image} className="size-12 shrink-0 rounded-lg object-cover" alt="" /> : <div className="grid size-12 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent-text"><MusicNotes size={20} /></div>}
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium" translate="no">{media.track.title}</p>
            <p className="truncate text-xs text-fg-muted" translate="no">{[media.track.artist, media.track.album].filter(Boolean).join(' · ')}</p>
          </div>
          {media.track.durationMs > 0 && <span className="shrink-0 font-mono text-xs text-fg-muted">{formatTime(media.positionMs)} / {formatTime(media.track.durationMs)}</span>}
        </div>
        <div className="flex gap-2">
          <button type="button" className={control} aria-label="上一首" disabled={busy || !state.controls?.previous} onClick={() => { void run('previous') }}><SkipBack size={17} /></button>
          <button type="button" className={control} aria-label={playing ? '暂停' : '播放'} disabled={busy || !(playing ? state.controls?.pause : state.controls?.play)} onClick={() => { void run(playing ? 'pause' : 'resume') }}><PlayPause size={17} /></button>
          <button type="button" className={control} aria-label="下一首" disabled={busy || !state.controls?.next} onClick={() => { void run('next') }}><SkipForward size={17} /></button>
        </div>
      </div>}
      <SettingRow title="连接客户端" hint="添加专用黑洞设备；原始音频、歌词、封面和控制通过本机通路同步。">
        <Toggle label="连接网易云音乐" checked={!system && (connected || state.phase === 'connecting')} disabled={busy || system} onChange={on => { void run(on ? 'connect' : 'disconnect') }} />
      </SettingRow>
      <SettingRow title="强制接管" hint="跳过客户端版本白名单，尝试适配模块编号变化及更多 PCM 格式；仍检查数据长度、时间戳与内存边界。">
        <Toggle label="强制接管" checked={force} disabled={connected || busy} onChange={value => { setForce(value); localStorage.setItem('jap.external.force', value ? '1' : '0') }} />
      </SettingRow>
      {connected && !system && (
        <>
          <p className="text-xs leading-relaxed text-fg-muted">在网易云输出设备中选择 <span className="text-accent-text">Just A Player HiFi Bridge (Black Hole)</span>，客户端最终输出会直接丢弃，DAC 交给本播放器。也可在下方直接切换。</p>
          {state.phase === 'ready' && (
            <div className="grid gap-2">
              <button type="button" disabled={busy || !!routeHint} aria-describedby={routeHint ? routeHintId : undefined} className="rounded-xl bg-accent px-4 py-2 text-sm text-on-accent disabled:opacity-50" onClick={() => { void run('route') }}>切换客户端到黑洞设备</button>
              {routeHint && (
                <p id={routeHintId} role="status" className="text-xs leading-relaxed text-fg-muted">
                  {routeHint} {state.snapshot?.deviceError}
                </p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3 rounded-xl bg-panel/60 p-3 text-xs">
            <div><span className="text-fg-muted">接收音频包</span><p className="mt-1 font-mono">{state.audioPackets.toLocaleString()}</p></div>
            <div><span className="text-fg-muted">黑洞已丢弃</span><p className="mt-1 font-mono">{(Number(state.nullBytes) / 1048576).toFixed(1)} MiB</p></div>
          </div>
          <p className="text-[11px] leading-relaxed text-fg-muted">虚拟设备仅出现在已连接的客户端内。FLAC 优先转交原始压缩包；其他编码可接收客户端音效处理前的 PCM。实际通路和 Bit-Perfect 状态见信号链。</p>
        </>
      )}
      {state.message && <p role="status" className="text-xs leading-relaxed text-accent-text">{state.message}</p>}
    </section>)
  )
}
