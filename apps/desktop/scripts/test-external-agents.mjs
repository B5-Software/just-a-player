import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const audio = readFileSync(new URL('../src/utility/external/netease-audio.js', import.meta.url), 'utf8')
const renderer = readFileSync(new URL('../src/utility/external/netease-renderer.js', import.meta.url), 'utf8')

function bootstrap({ force, version, pointerSize = 8, name = 'avcodec-58.dll' }) {
  const hooks = [], messages = []
  const codec = { name, getExportByName: key => key }
  const context = {
    Process: {
      pointerSize,
      findModuleByName: key => key === name ? codec : null,
      enumerateModules: () => [codec],
    },
    NativeFunction: function (name) { return () => name === 'avcodec_version' ? version : 0 },
    Interceptor: { attach: (name) => { hooks.push(name); return { detach() {} } } },
    rpc: { exports: {} }, send: value => messages.push(value),
  }
  runInNewContext(audio.replace('__FORCE__', String(force)), context)
  return { hooks, messages, rpc: context.rpc }
}

assert.throws(() => bootstrap({ force: false, version: 3824485 }), /强制接管/)
assert(bootstrap({ force: true, version: 3824485 }).hooks.includes('avcodec_receive_frame'))
assert(bootstrap({ force: true, version: 4000000, name: 'avcodec-60.dll' }).hooks.includes('avcodec_send_packet'))
assert.throws(() => bootstrap({ force: true, version: 3824484, pointerSize: 4 }), /64 位/)
const current = bootstrap({ force: false, version: 3824484 })
assert(current.messages.some(m => m.event === 'audioReady'))
assert.equal(typeof current.rpc.exports.snapshot().captured, 'number')
assert.equal(current.rpc.exports.snapshot().captured, 0)

const begin = renderer.indexOf('// BEGIN resolvePlayerModules')
const end = renderer.indexOf('// END resolvePlayerModules')
assert(begin >= 0 && end > begin, 'renderer module resolver markers are missing')
const resolverSource = renderer.slice(begin, end)
const resolverContext = {}
runInNewContext(resolverSource + '\n;globalThis.resolvePlayerModules = resolvePlayerModules;', resolverContext)
const resolve = resolverContext.resolvePlayerModules
assert.equal(typeof resolve, 'function')
assert.match(renderer, /resolvePlayerModules\(require\)/, 'collect must use the shared resolver')

const tool = { getStore() {}, getDispatch() {} }
const audioApi = { getOutputDevices() {}, setOutputDevice() {} }
const progress = { getValue() { return 42.5 }, subscribe() {} }
const client = (modules) => ({ c: Object.fromEntries(Object.entries(modules).map(([id, exports]) => [id, { exports }])) })

const oldClient = resolve(client({
  '8': { a: tool },
  '109': { b: progress },
  '4': { AudioPlayer: audioApi },
}))
assert.equal(oldClient.tool, tool)
assert.equal(oldClient.progress, progress)
assert.equal(oldClient.audio, audioApi)
assert.equal(oldClient.sources.progress, "require.c['109'].exports.b")

const newClient = resolve(client({
  '8': { a: tool },
  '109': { b: () => {} }, // 3.1.42 accidentally reused module 109 for MD5
  '117': { f: progress },
  '4': { AudioPlayer: audioApi },
}))
assert.equal(newClient.progress, progress)
assert.equal(newClient.sources.progress, "require.c['117'].exports.f")

const renamed = resolve(client({
  '990': { x: tool, y: audioApi },
  '991': { p: progress },
}))
assert.equal(renamed.tool, tool)
assert.equal(renamed.progress, progress)
assert.equal(renamed.audio, audioApi)
assert.equal(renamed.sources.tool, 'cached-exports')
assert.equal(renamed.sources.progress, 'cached-exports')
assert.equal(renamed.sources.audio, 'cached-exports')

const missing = resolve(client({ '109': { b: () => {} } }))
assert.equal(missing.tool, null)
assert.equal(missing.progress, null)
assert.equal(missing.audio, null)

const decoy = resolve(client({ '117': { f: { getValue() { return NaN }, subscribe() {} } }, '109': { b: progress } }))
assert.equal(decoy.progress, progress)
console.log('External adapter version gates and module resolution: normal, forced, renamed module, native pointer ABI passed.')

// Exercise the device and progress state machine with ordinary JS promises.
// There is no native client or audio device in this fixture.
const collectSource = renderer.slice(renderer.indexOf('function collect('), renderer.indexOf('\nlet cachedContext'))
const reads = []
const changes = []
const timers = new Map()
let timerId = 0
let reportedProgress = 4
const bridge = {
  tool: { getStore: () => ({ playing: { playingState: 2 } }), getDispatch: () => () => {} },
  progress: { getValue() { if (reportedProgress === null) throw new Error('Progress unavailable'); return reportedProgress } },
  audio: {
    getOutputDevices: () => new Promise(resolve => reads.push(resolve)),
    setOutputDevice: () => new Promise(resolve => changes.push(resolve))
  }
}
const rendererFixture = {
  location: { pathname: '/pub/app.html' },
  window: { __JAP_EXTERNAL_PLAYER_BRIDGE__: bridge },
  setTimeout: callback => { timers.set(++timerId, callback); return timerId },
  clearTimeout: id => timers.delete(id)
}
runInNewContext(collectSource + '\n;globalThis.collect = collect;', rendererFixture)
const collect = rendererFixture.collect
const flush = () => new Promise(resolve => setImmediate(resolve))
const device = { type: 'Wasapi', id: 3, deviceId: 'device-3', name: 'Fixture output' }
const result = { currentDevice: device, totalDevices: [] }
const read = id => collect([{ action: 'devices', id, force: true }], false)

assert.equal(collect([], false).positionMs, 4000)
reportedProgress = null
assert.equal(collect([], false).positionValid, false)
reportedProgress = 0
assert.equal(collect([], false).positionValid, true)

read(1)
await flush()
timers.get(timerId)()
read(2)
await flush()
reads[1](result)
await flush()
reads[0]({ ...result, currentDevice: { ...device, name: 'Stale' } })
await flush()
assert.equal(collect([], false).devicesReadId, 2)
assert.equal(collect([], false).devices.currentDevice.name, device.name)
assert.equal(timers.size, 0)

read(3)
await flush()
collect([{ action: 'device', id: 4, device }], false)
await flush()
read(5)
await flush()
assert.equal(reads.length, 3, 'readback must wait for the output change')
reads[2](result)
await flush()
assert.equal(collect([], false).devicesReadId, 0, 'a read issued before the switch is stale')
changes[0]()
await flush()
read(6)
await flush()
reads[3](result)
await flush()
assert.equal(collect([], false).deviceAppliedId, 4)
assert.equal(collect([], false).devicesReadId, 6)
assert.equal(timers.size, 0)
console.log('External device reads discard timed-out responses and confirm only after a completed switch.')
