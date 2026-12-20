import assert from 'node:assert/strict'
import { build } from 'vite'
import { resolve } from 'node:path'
const cwd=resolve(import.meta.dirname,'..'), out=resolve(cwd,'test-results/external-routing')
await build({configFile:false,build:{lib:{entry:resolve(cwd,'src/utility/external-player.ts'),formats:['es'],fileName:()=>'adapter.mjs'},outDir:out,emptyOutDir:false,rollupOptions:{external:id=>id==='frida'||id.startsWith('node:')}}})
const {ExternalPlayer}=await import(new URL('../test-results/external-routing/adapter.mjs',import.meta.url))
const opened=[],pushed=[]
const engine={send(){},closeLive(){},openLive:json=>opened.push(JSON.parse(json)),pushLive:(pts,frames,data)=>pushed.push([pts,frames,data])}
const adapter=new ExternalPlayer(engine,'unused',()=>{})
const snapshot={found:true,acks:[],track:{id:'test',title:'Test',artist:'B5-Software',album:'CI',durationMs:60000,coverUrl:''},state:'playing',positionMs:40000,speed:1,lyrics:{trackId:'test',lines:[],translation:[],romanization:[],yrc:'',offset:0},devices:null}
adapter.state={phase:'routing',snapshot,audioPackets:0,nullBytes:'0',cover:null};adapter.seekTargetMs=15000;adapter.seekStreamFloor=1
const packet={event:'audio',stream:2,pts:'2867200',frames:32768,codec:'flac',encoding:'flac',float:false,sampleRate:192000,channels:2,bits:24,streaminfo:new Array(34).fill(0)}
adapter.onAudio(packet,Buffer.from([1]))
assert.equal(opened.length,0);assert.equal(adapter.seekTargetMs,15000,'a stale UI clock must not consume the seek trim')
adapter.onAudio({...packet,pts:'4816896'},Buffer.from([2]));assert.equal(opened.length,0,'old read-ahead must not establish the new clock')
adapter.state.snapshot={...snapshot,positionMs:15000}
adapter.onAudio(packet,Buffer.from([3]));assert.equal(opened.length,1);assert.equal(opened[0].startFrame+opened[0].trimStartFrames,2880000)
adapter.onAudio({...packet,stream:1,pts:'4816896'},Buffer.from([4]));assert.equal(opened.length,1);assert.equal(pushed.length,1)
adapter.onAudio({...packet,pts:String(2867200+32768)},Buffer.from([5]));assert.equal(pushed.length,2)
const jpeg=new Uint8Array([255,216,255,224]), fetch=globalThis.fetch,now=Date.now
let calls=0,clock=now();Date.now=()=>clock
globalThis.fetch=async()=>++calls===1?new Response('',{status:503}):new Response(jpeg,{headers:{'content-type':'image/jpg'}})
const covers=new ExternalPlayer(engine,'unused',()=>{}), source={...snapshot,track:{...snapshot.track,coverUrl:'https://p1.music.126.net/test.jpg'}}
try{
 covers.onSnapshot(source);await new Promise(r=>setTimeout(r,0));assert.equal(calls,1);assert.equal(covers.snapshot().cover,null)
 clock+=2000;covers.onSnapshot(source);await new Promise(r=>setTimeout(r,0));assert.equal(calls,2);assert.equal(covers.snapshot().cover.mime,'image/jpeg')
}finally{globalThis.fetch=fetch;Date.now=now;await covers.disconnect()}
const nextOpened=[],commands=[]
const next=new ExternalPlayer({send:json=>commands.push(JSON.parse(json)),closeLive(){},openLive:json=>nextOpened.push(JSON.parse(json)),pushLive(){}},'unused',()=>{})
next.state={phase:'routing',snapshot:{...snapshot,positionMs:59000},audioPackets:0,nullBytes:'0',cover:null}
next.lastNativeState='playing';next.stream='test:3:flac:';next.nextFrame=12000000
next.onAudio({...packet,stream:4,pts:'0'},Buffer.from([8]))
assert.equal(nextOpened.length,0,'next decoder read-ahead must wait for matching metadata')
assert.equal(next.pendingAudio.length,1)
next.onSnapshot({...snapshot,track:{...snapshot.track,id:'next',title:'Next'},positionMs:200})
assert.equal(nextOpened.length,1)
assert.equal(nextOpened[0].track.title,'Next')
assert.equal(nextOpened[0].startFrame,0,'natural advancement keeps the first packet')
assert.equal(commands.filter(c=>c.type==='seek'||c.type==='play').length,0,'no competing local seek/play during natural next')
next.engineEvent({type:'error',message:'An unrelated library probe failed'})
assert.equal(next.snapshot().phase,'routing')
next.onSnapshot({...snapshot,track:{...snapshot.track,id:'next',title:'Next'},state:'stopped',positionMs:60000})
assert.equal(next.capturePaused,false,'between-track stopped state must keep capture armed')
const transient=new ExternalPlayer(engine,'unused',()=>{})
transient.state={phase:'ready',snapshot,audioPackets:0,nullBytes:'0',cover:null};transient.virtual={}
let attempts=0;transient.rpc=async()=>{if(++attempts<=2)throw Error('Temporary timeout');return{buffers:0,discardedBytes:'0'}};transient.command=async()=>{}
await transient.poll();await transient.poll();assert.equal(transient.snapshot().phase,'ready');await transient.poll();assert.equal(transient.pollFailures,0)
console.log('Live routing passed: exact seek, stale generations, natural next/read-ahead, transient retry, unrelated probe errors, JPEG and cover retry.')

const unsafe = new ExternalPlayer({
  send() {}, closeLive() {},
  openLive() { assert.fail('unverified audio opened a Rust stream') },
  pushLive() { assert.fail('unverified audio reached Rust') }
}, 'unused', () => {})
unsafe.state = { phase: 'routing', snapshot, audioPackets: 0, nullBytes: '0', cover: null }
unsafe.lastNativeState = 'playing'
const errors = [], seeks = []
unsafe.fail = async error => { errors.push(error) }
unsafe.command = async action => { seeks.push(action) }
unsafe.onSnapshot({ ...snapshot, positionMs: 0, positionValid: false })
assert.equal(unsafe.snapshot().snapshot.positionMs, snapshot.positionMs)
assert.equal(unsafe.snapshot().snapshot.positionValid, false)
assert.deepEqual(seeks, [])
unsafe.onAudio({ ...packet, encoding: 'pcm', pcmFormat: 'i16' }, Buffer.alloc(4))
unsafe.onAudio({ ...packet, pts: null }, Buffer.alloc(4))
assert.equal(errors.length, 2)
assert.equal(unsafe.snapshot().audioPackets, 0)

const device = { name: 'Fixture', type: 'Wasapi', id: 1, deviceId: 'fixture' }
const restore = new ExternalPlayer(engine, 'unused', () => {})
restore.renderer = {}
restore.state = { ...unsafe.state, snapshot: { ...snapshot, devices: { currentDevice: device, totalDevices: [] }, deviceAppliedId: 3, devicesReadId: 4 } }
let reads = 0
restore.command = async () => {
  reads++
  const currentDevice = reads === 1 ? { ...device, deviceId: 'different-device' } : device
  restore.state.snapshot = { ...restore.state.snapshot, deviceAppliedId: 5, devicesReadId: 5 + reads, devices: { currentDevice, totalDevices: [] } }
}
assert.equal(await restore.waitForDevice(5, device, 1200), true)
assert.equal(reads, 2, 'neither a stale reading nor a different device with the same name may confirm restoration')
console.log('Live routing rejects unverified FLAC, skips seeks on unavailable progress and requires fresh exact device readback.')

const sync = new ExternalPlayer(engine, 'unused', () => {})
const syncAttempts = []
const syncFailures = []
sync.virtual = {}
sync.rpc = async () => ({ buffers: 0, discardedBytes: '0' })
sync.command = async () => {}
sync.action = async (action, position) => { syncAttempts.push([action, position]) }
sync.fail = async message => {
  syncFailures.push(message)
  sync.state.phase = 'error'
}
sync.state = { ...unsafe.state, snapshot: { ...snapshot, positionMs: 0, positionValid: true } }
sync.lastNativeState = 'playing'
const realNow = Date.now
let clockMs = realNow()
Date.now = () => clockMs
try {
  sync.onSnapshot({ ...sync.state.snapshot, positionMs: 0 })
  sync.engineEvent({ type: 'position', positionMs: 4000, durationMs: 60000 })
  clockMs += 4000
  await sync.poll()
  sync.engineEvent({ type: 'bufferReset', automatic: true })
  assert.deepEqual(syncAttempts, [], 'stalled source timing must not request a seek back to zero')
  assert.match(sync.snapshot().message, /未更新播放进度/)

  sync.onSnapshot({ ...sync.state.snapshot, positionMs: 12000 })
  sync.seekTargetMs = 12000
  sync.lastSeekAt = clockMs
  clockMs += 3000
  sync.engineEvent({ type: 'bufferReset', automatic: true })
  await sync.poll()
  assert.deepEqual(syncAttempts, [], 'pending sync must suppress competing auto-seeks')
  assert.equal(syncFailures.length, 0)

  clockMs += 6000
  await sync.poll()
  assert.deepEqual(syncAttempts, [], 'a failed sync must not restart the seek loop')
  assert.match(syncFailures[0], /超时/)
  assert.equal(sync.snapshot().phase, 'error')
} finally {
  Date.now = realNow
}
console.log('Live routing pauses sync for a frozen source and stops after one unconfirmed seek.')

function pausedRouting() {
  const transport = [], commands = [], streams = []
  const player = new ExternalPlayer({
    send: json => commands.push(JSON.parse(json).type),
    closeLive() {},
    openLive: json => streams.push(JSON.parse(json)),
    pushLive() {}
  }, 'unused', () => {})
  player.renderer = {}
  player.audio = {}
  player.state = { ...unsafe.state, snapshot }
  player.lastNativeState = 'playing'
  player.command = async (action, extra) => { transport.push([action, extra?.positionMs]) }
  player.rpc = async () => {}
  return { player, transport, commands, streams }
}

const localPause = pausedRouting()
await localPause.player.action('pause')
localPause.player.onSnapshot({ ...snapshot, state: 'paused', positionMs: 0 })
assert.equal(localPause.player.snapshot().snapshot.positionMs, 40000)
const localCommand = localPause.player.command
localPause.player.command = async (action, extra) => {
  await localCommand(action, extra)
  if (action === 'resume') localPause.player.onSnapshot({ ...snapshot, positionMs: 0 })
}
await localPause.player.action('resume')
assert.deepEqual(localPause.transport, [
  ['pause', undefined], ['resume', undefined], ['seek', 40000]
], 'a transient zero from the paused source must not restart playback')
assert.equal(localPause.commands.filter(action => action === 'stop').length, 1, 'resume only resets the decoder once')
localPause.player.onAudio({ ...packet, pts: '0' }, Buffer.from([0]))
assert.equal(localPause.streams.length, 0, 'the packet from the beginning cannot reset the live timeline')
localPause.player.onAudio({ ...packet, pts: '7675904' }, Buffer.from([1]))
assert.equal(localPause.streams.length, 1)
assert.equal(localPause.streams[0].startFrame + localPause.streams[0].trimStartFrames, 7680000)

const clientPause = pausedRouting()
clientPause.player.onSnapshot({ ...snapshot, state: 'paused', positionMs: 0 })
clientPause.player.onSnapshot({ ...snapshot, state: 'stopped', positionMs: 0 })
clientPause.player.onSnapshot({ ...snapshot, positionMs: 0 })
await clientPause.player.resumeCapture
assert.deepEqual(clientPause.transport, [['seek', 40000]], 'client-side pause/resume uses the same checkpoint')

const changedWhilePaused = pausedRouting()
await changedWhilePaused.player.action('pause')
changedWhilePaused.player.onSnapshot({ ...snapshot, state: 'paused', track: { ...snapshot.track, id: 'other' }, positionMs: 0 })
await changedWhilePaused.player.action('resume')
assert.equal(changedWhilePaused.transport.at(-1)[1], 0, 'a different track cannot inherit the paused position')

const repeat = pausedRouting()
repeat.player.onSnapshot({ ...snapshot, positionMs: 59000, state: 'stopped' })
repeat.player.onSnapshot({ ...snapshot, positionMs: 5 })
repeat.player.onAudio({ ...packet, pts: '0' }, Buffer.from([0]))
assert.equal(repeat.streams[0].startFrame, 0, 'a real natural repeat starts at the beginning')
assert.deepEqual(repeat.transport, [])

const seekWhilePaused = pausedRouting()
await seekWhilePaused.player.action('pause')
await seekWhilePaused.player.action('seek', 0)
seekWhilePaused.player.onSnapshot({ ...snapshot, state: 'paused', positionMs: 40000 })
await seekWhilePaused.player.action('resume')
assert.equal(seekWhilePaused.transport.at(-1)[1], 0, 'an explicit seek to zero must override the paused checkpoint')

const interruptedResume = pausedRouting()
await interruptedResume.player.action('pause')
interruptedResume.player.onSnapshot({ ...snapshot, state: 'paused', positionMs: 40000 })
const enabling = Promise.withResolvers()
const enabled = Promise.withResolvers()
interruptedResume.player.rpc = async (_script, method, enable) => {
  if (method === 'enable' && enable) {
    enabling.resolve()
    await enabled.promise
  }
}
const resume = interruptedResume.player.action('resume')
await enabling.promise
await interruptedResume.player.action('pause')
enabled.resolve()
await resume
assert.equal(interruptedResume.player.capturePaused, true)
assert.equal(interruptedResume.transport.filter(([action]) => action === 'seek').length, 0, 'a cancelled resume cannot seek after a newer pause')
console.log('Live routing preserves the pause checkpoint and respects explicit seeks.')
