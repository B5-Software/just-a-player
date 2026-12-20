export interface ExternalDevice {
  name: string
  type: string
  id: number
  deviceId: string
}
export interface ExternalSnapshot {
  found: boolean
  acks: number[]
  /** Webpack module sources resolved for this client version. */
  modules?: { tool: string; progress: string; audio: string }
  track: { id: string; title: string; artist: string; album: string; durationMs: number; coverUrl: string; localPath?: string }
  state: 'playing' | 'paused' | 'stopped'
  positionMs: number
  positionValid?: boolean
  speed: number
  mode?: 'off' | 'all' | 'one' | 'shuffle' | 'fm' | 'ai'
  queue?: {
    name: string
    items: { id: string; title: string; artist: string; album: string; durationMs: number }[]
    total: number
    truncated: boolean
  }
  lyrics: {
    trackId: string
    type: string
    offset: number
    lines: { time: number; lyric: string }[]
    translation: { time: number; lyric: string }[]
    romanization: { time: number; lyric: string }[]
    yrc: string
  }
  devices: { currentDevice: ExternalDevice; totalDevices: { type: string; devices: ExternalDevice[] }[] } | null
  devicesReadId?: number
  deviceAppliedId?: number
  deviceError: string | null
}
export interface MacExternalInfo {
  pid: number
  sampleRate: number
  channels: number
  accessibility: boolean
  muteOriginal: boolean
  audioActive: boolean
  liked?: boolean
}
export interface ExternalPlayerState {
  source?: 'system-media' | 'macos-tap'
  controls?: { play: boolean; pause: boolean; next: boolean; previous: boolean }
  macos?: MacExternalInfo
  lyricsText?: string | null
  phase: 'disconnected' | 'connecting' | 'ready' | 'routing' | 'error'
  message: string
  snapshot: ExternalSnapshot | null
  path: string | null
  /** Omitted in incremental events when the image did not change. */
  cover?: { mime: string; data: Uint8Array } | null
  audioPackets: number
  nullBytes: string
}
export function externalPosition(snapshot: ExternalSnapshot | null | undefined): number | undefined {
  if (snapshot && snapshot.positionValid !== false && Number.isSafeInteger(snapshot.positionMs) && snapshot.positionMs >= 0)
    return snapshot.positionMs
  return undefined
}
export type ExternalAction =
  | 'connect'
  | 'connectSystem'
  | 'disconnect'
  | 'route'
  | 'unroute'
  | 'muteOriginalOn'
  | 'muteOriginalOff'
  | 'pause'
  | 'resume'
  | 'next'
  | 'previous'
  | 'seek'
  | 'status'
  | 'playIndex'
  | 'repeatOff'
  | 'repeatAll'
  | 'repeatOne'
  | 'shuffleOn'
  | 'shuffleOff'
  | 'like'
  | 'volumeUp'
  | 'volumeDown'
  | 'toggleLyrics'
  | 'resetStream'
