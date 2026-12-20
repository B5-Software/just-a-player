'use strict';
const cef = Process.getModuleByName('libcef.dll');
const force = __FORCE__;
if (Process.pointerSize !== 8) throw new Error('当前原生适配器需要 64 位客户端');
if (!force && new NativeFunction(cef.getExportByName('cef_version_info'), 'int', ['int'])(0) !== 91)
    throw new Error('这版客户端的 CEF ABI 尚未验证；可以开启“强制接管”继续尝试');
const getContext = new NativeFunction(cef.getExportByName('cef_v8context_get_current_context'), 'pointer', []);
const inContext = new NativeFunction(cef.getExportByName('cef_v8context_in_context'), 'int', []);
const freeString = new NativeFunction(cef.getExportByName('cef_string_userfree_utf16_free'), 'void', ['pointer']);
const pending = [], errors = [];
let busy = false, last = 0, stopped = false, stopRequested = false, sequence = 0, previous = '';
function release(p) { if (!p.isNull()) new NativeFunction(p.add(16).readPointer(), 'int', ['pointer'])(p); }
function string(s) { const data = Memory.allocUtf16String(s), p = Memory.alloc(24); p.writePointer(data); p.add(8).writeU64(s.length); p.add(16).writePointer(ptr(0)); return { p, data }; }

// Resolve the player APIs from already cached webpack exports. It never runs a
// module factory, so a renamed module cannot execute arbitrary client code.
// Known module numbers are fast paths; the API-shape search keeps the adapter
// working when NetEase ships a new web app without changing CEF/FFmpeg.
// BEGIN resolvePlayerModules
function resolvePlayerModules(require) {
    const cache = require && require.c;
    function isTool(value) {
        return !!value && typeof value.getStore === 'function' && typeof value.getDispatch === 'function';
    }
    function isAudio(value) {
        return !!value && typeof value.getOutputDevices === 'function' && typeof value.setOutputDevice === 'function';
    }
    function isProgress(value) {
        if (!value || typeof value.getValue !== 'function' || typeof value.subscribe !== 'function') return false;
        try { return Number.isFinite(Number(value.getValue())); } catch { return false; }
    }
    function cachedValues() {
        const out = [];
        if (!cache) return out;
        for (const id of Object.keys(cache)) {
            try {
                const exports = cache[id] && cache[id].exports;
                if (!exports || (typeof exports !== 'object' && typeof exports !== 'function')) continue;
                for (const key of Object.keys(exports)) {
                    try { out.push(exports[key]); } catch {}
                }
            } catch {}
        }
        return out;
    }
    const exactTool = cache && cache['8'] && cache['8'].exports && cache['8'].exports.a;
    const legacyProgress = cache && cache['109'] && cache['109'].exports && cache['109'].exports.b;
    const currentProgress = cache && cache['117'] && cache['117'].exports && cache['117'].exports.f;
    const exactAudio = cache && cache['4'] && cache['4'].exports && cache['4'].exports.AudioPlayer;
    let cached = null;
    const fallback = () => cached || (cached = cachedValues());
    const tool = isTool(exactTool) ? exactTool : fallback().find(isTool) || null;
    const progress = isProgress(legacyProgress) ? legacyProgress :
        isProgress(currentProgress) ? currentProgress : fallback().find(isProgress) || null;
    const audio = isAudio(exactAudio) ? exactAudio : fallback().find(isAudio) || null;
    return {
        tool, progress, audio,
        sources: {
            tool: tool === exactTool && tool ? "require.c['8'].exports.a" : tool ? 'cached-exports' : '',
            progress: progress === legacyProgress && progress ? "require.c['109'].exports.b" :
                progress === currentProgress && progress ? "require.c['117'].exports.f" :
                progress ? 'cached-exports' : '',
            audio: audio === exactAudio && audio ? "require.c['4'].exports.AudioPlayer" : audio ? 'cached-exports' : ''
        }
    };
}
// END resolvePlayerModules

// Runs only on CEF's renderer thread, inside its current V8 context. Only the
// known player, progress, lyrics and device fields are copied out of the client.
function collect(commands, finish) {
    if (location.pathname !== '/pub/app.html') return { found: false };
    const key = '__JAP_EXTERNAL_PLAYER_BRIDGE__';
    if (!window[key]) {
        let require = null;
        const chunks = window.webpackJsonp, id = 'jap_bridge_' + Date.now();
        chunks.push([[id], { [id]: (m, e, r) => { require = r; } }, [[id]]]);
        if (!require) throw new Error('客户端模块运行时不可用');
        delete require.m[id]; delete require.c[id];
        const at = chunks.findIndex(c => c && c[0] && c[0].includes(id)); if (at >= 0) chunks.splice(at, 1);
        const modules = resolvePlayerModules(require);
        if (!modules.tool) throw new Error('客户端播放器状态接口不匹配');
        if (!modules.progress) throw new Error('客户端播放进度接口不匹配');
        if (!modules.audio) throw new Error('客户端音频设备接口不匹配');
        Object.defineProperty(window, key, { configurable: true, value: {
            tool: modules.tool, progress: modules.progress, audio: modules.audio,
            modules: modules.sources, lyricId: '', devices: null, devicesPending: null,
            devicesRequestedAt: 0, devicesReadId: 0, deviceChangePending: 0,
            deviceAppliedId: 0, deviceOperation: null, deviceError: null
        } });
    }
    const bridge = window[key], acks = [], dispatch = bridge.tool.getDispatch();
    function cancelDeviceRead() {
        if (!bridge.devicesPending) return;
        clearTimeout(bridge.devicesPending.timer);
        bridge.devicesPending = null;
    }
    let state = bridge.tool.getStore();
    for (const c of commands) {
        const p = state.playing;
        const action = c.action;
        if (action === 'pause') dispatch({ type: 'playing/pause', payload: {} });
        else if (action === 'resume') dispatch({ type: 'playing/resume', payload: { triggerScene: 'miniBar' } });
        else if (action === 'next' || action === 'previous') dispatch({ type: p.playingMode === 'playFm' ? (action === 'next' ? 'fmPlaying/playNext' : 'fmPlaying/playPre') : 'playingList/jump2Track', payload: { flag: action === 'next' ? 1 : -1, type: 'call', triggerScene: 'miniBar' } });
        else if (action === 'seek') dispatch({ type: 'playing/setPlayingPosition', payload: { duration: Math.max(0, Math.min(Number(p.resourceDuration) || 0, c.positionMs / 1000)) } });
        else if (action === 'playIndex') {
            const item = state.playingList?.curPlayingList?.[c.positionMs];
            if (!item) throw new Error('这首歌曲已不在客户端队列中');
            dispatch({ type: 'playing/playOneTrackInPlayingList', payload: { item, switchType: 'call', flag: 0, triggerScene: 'playingList' } });
        }
        else if (['repeatOff','repeatAll','repeatOne','shuffleOn','shuffleOff'].includes(action)) {
            const playingMode = {repeatOff:'playOrder',repeatAll:'playCycle',repeatOne:'playOneCycle',shuffleOn:'playRandom',shuffleOff:'playCycle'}[action];
            dispatch({type:'playing/switchPlayingMode',payload:{playingMode,triggerScene:'miniBar',HeartBeatFlage:false}});
        }
        else if (action === 'devices') {
            const now = Date.now(), lastRequest = Number(bridge.devicesRequestedAt) || 0;
            if (!bridge.deviceChangePending && !bridge.devicesPending && (c.force || now - lastRequest > 5000)) {
                bridge.devicesRequestedAt = now;
                const request = {};
                bridge.devicesPending = request;
                const finishRead = (devices, error) => {
                    if (bridge.devicesPending !== request) return;
                    cancelDeviceRead();
                    bridge.deviceError = error;
                    bridge.devicesReadId = devices ? c.id : 0;
                    if (devices) bridge.devices = devices;
                    bridge.devicesRequestedAt = error ? Date.now() : 0;
                };
                request.timer = setTimeout(() => finishRead(null, '设备枚举超时'), 2500);
                Promise.resolve().then(() => bridge.audio.getOutputDevices()).then(
                    devices => {
                        if (devices?.currentDevice && Array.isArray(devices.totalDevices)) finishRead(devices, null);
                        else finishRead(null, '设备枚举结果无效');
                    },
                    error => finishRead(null, String(error))
                );
            }
        }
        else if (action === 'device') {
            cancelDeviceRead();
            bridge.devicesReadId = 0;
            bridge.deviceChangePending = c.id;
            bridge.deviceAppliedId = 0;
            bridge.deviceError = null;
            bridge.deviceOperation = Promise.resolve(bridge.deviceOperation).then(async () => {
                if (bridge.deviceChangePending !== c.id) return;
                try {
                    const { id, name, deviceId, type } = c.device;
                    await bridge.audio.setOutputDevice({ type, device: { id, name, deviceId } });
                    if (bridge.deviceChangePending === c.id) bridge.deviceAppliedId = c.id;
                } catch (error) {
                    if (bridge.deviceChangePending === c.id) bridge.deviceError = String(error);
                } finally {
                    if (bridge.deviceChangePending === c.id) {
                        bridge.deviceChangePending = 0;
                        bridge.devicesRequestedAt = 0;
                    }
                }
            });
        }
        else throw new Error('未知播放器控制指令');
        acks.push(c.id);
    }
    state = bridge.tool.getStore();
    const p = state.playing || {}, l = state['async:lyric'] || {}, track = p.curPlaying?.track || {};
    const localPath = String(p.curPlaying?.localTrack?.filename || '');
    const onlineId = p.onlineResourceId && p.onlineResourceId !== '0' ? p.onlineResourceId : '';
    const id = String(onlineId || p.resourceTrackId || localPath || p.playId || '');
    const coverUrl = [p.resourceCoverUrl, track.album?.cover, track.album?.picUrl, track.al?.picUrl]
        .find(value => typeof value === 'string' && /^(?:https?:|data:image\/)/i.test(value)) || '';
    if (id && bridge.lyricId !== id && !finish) {
        bridge.lyricId = id;
        dispatch({ type: 'async:lyric/fetchLyric', payload: { force: true } });
    }
    const list = state.playingList?.curPlayingList || [];
    const queueName = String(p.curPlaying?.text || '网易云播放队列').slice(0,160);
    const queueChanged = bridge.queueSource !== list || bridge.queueUpdate !== state.playingList?.updateNumber || bridge.queueName !== queueName;
    bridge.queueSource = list; bridge.queueUpdate = state.playingList?.updateNumber; bridge.queueName = queueName;
    let positionMs = null;
    try {
        const value = bridge.progress.getValue();
        if (typeof value === 'number' || (typeof value === 'string' && value.trim())) {
            const ms = Math.round(Number(value) * 1000);
            if (Number.isSafeInteger(ms) && ms >= 0) positionMs = ms;
        }
    } catch { /* The progress source may be unavailable during a track change. */ }
    const snapshot = {
        found: true, acks, modules: bridge.modules, track: { id, title: String(p.resourceName || ''), artist: (p.resourceArtists || []).map(x => x.name).join(' / '), album: String(track.album?.name || track.al?.name || ''), durationMs: Math.round((Number(p.resourceDuration) || 0) * 1000), coverUrl, localPath },
        state: p.playingState === 2 ? 'playing' : p.playingState === 1 ? 'paused' : 'stopped', positionMs: positionMs ?? 0, positionValid: positionMs !== null, speed: Number(p.playingSpeed) || 1,
        mode: {playOrder:'off',playCycle:'all',playOneCycle:'one',playRandom:'shuffle',playFm:'fm',playAi:'ai'}[p.playingMode] || 'all',
        queue: queueChanged ? { name: queueName, total: list.length, truncated: list.length > 2000, items: list.slice(0,2000).map(item => {
            const t=item.track || item.localTrack || {};
            return {id:String(item.resourceId||item.trackId||item.id||''),title:String(t.name||t.title||item.text||'').slice(0,160),artist:(t.artists||t.ar||[]).map(a=>a.name).join(' / ').slice(0,96),album:String(t.album?.name||t.al?.name||'').slice(0,96),durationMs:Number(t.duration||t.dt||0)};
        }) } : undefined,
        lyrics: { trackId: String(l.resourceTrackId || ''), type: l.currentUsedLyric, offset: l.offset || 0, lines: l.lyricLines || [], translation: l.tlyricLines || [], romanization: l.romaLyricLines || [], yrc: l.yrcInfo?.yrc || '' },
        devices: bridge.devices, devicesReadId: bridge.devicesReadId,
        deviceAppliedId: bridge.deviceAppliedId, deviceError: bridge.deviceError
    };
    if (finish) {
        cancelDeviceRead();
        bridge.deviceChangePending = 0;
        delete window[key];
        snapshot.cleaned = true;
    }
    return snapshot;
}

let cachedContext = ptr(0), runner = ptr(0), posted = false, refs = 1;
const hooks = [], task = Memory.alloc(48), callbacks = [];
let candidates = [], scannedBytes = 0, discovery = 'waiting', retryTimer = null, rescanAttempts = 0, rememberedTried = false;
// One native CEF reference is cached for this renderer process. It has no JS
// callbacks and survives detaching the agent, so reconnecting while paused does
// not require waiting for an unrelated page event. Replaced contexts are freed
// on the owning renderer thread; the final reference ends with the process.
const kernel = Process.getModuleByName('kernel32.dll');
const getEnvironment = new NativeFunction(kernel.getExportByName('GetEnvironmentVariableW'), 'uint', ['pointer','pointer','uint']);
const setEnvironment = new NativeFunction(kernel.getExportByName('SetEnvironmentVariableW'), 'int', ['pointer','pointer']);
const cacheName = Memory.allocUtf16String('JAP_CEF_PLAYER_CONTEXT');
function rememberedContext() {
    const text=Memory.alloc(128), length=getEnvironment(cacheName,text,64);
    if(!length||length>=64)return ptr(0);
    const raw=text.readUtf16String(length);
    if(!/^0x[0-9a-f]+$/i.test(raw))return ptr(0);
    const p=ptr(raw);
    try {
        if(p.readU64().toNumber()!==112||p.add(112).readS32()<1||!p.sub(8).readPointer().equals(p.sub(32)))return ptr(0);
        for(let offset=8;offset<112;offset+=8)if(!insideCef(p.add(offset).readPointer()))return ptr(0);
        return p;
    }catch{return ptr(0);}
}
function instructions(address, limit) {
    const out = []; let p = address;
    for (let i=0;i<limit;i++) { const item=Instruction.parse(p); out.push(item); p=item.next; if(item.mnemonic==='ret')break; }
    return out;
}
function directCall(i) { return i.mnemonic==='call' && /^0x[0-9a-f]+$/i.test(i.opStr) ? ptr(i.opStr) : null; }
function insideCef(p) { return p.compare(cef.base)>=0 && p.compare(cef.base.add(cef.size))<0; }
function discoverContexts() {
    if (!cachedContext.isNull() || stopped) return;
    try {
        candidates = []; scannedBytes = 0;
        const remembered = rememberedContext();
        if (!remembered.isNull() && !rememberedTried) {
            // Try the cached context before paying for a full heap scan. A
            // failed attempt triggers a normal scan on the next retry.
            rememberedTried = true;
            candidates.push(remembered);
            discovery = 'rememberedContext';
            schedule();
            if (!posted) scheduleRescan();
            return;
        }
        // Recover the exact C API callback table from this loaded CEF build.
        // The V8-context wrapper has a public 112-byte API, a 32-byte owner
        // header and its native reference counter immediately after the API.
        let descriptor=null;
        for(const call of instructions(cef.getExportByName('cef_v8context_get_current_context'),64).map(directCall).filter(Boolean)) {
            if(!insideCef(call))continue;
            const wrap=instructions(call,64), allocation=wrap.findIndex(i=>i.mnemonic==='mov' && /^ecx, 0x98$/i.test(i.opStr));
            if(allocation<0)continue;
            const calls=wrap.slice(allocation+1).map(directCall).filter(Boolean);
            if(calls.length<2)continue;
            const table=new Map();let loaded=null,vtable=null,validSize=false;
            for(const i of instructions(calls[1],96)) {
                if(i.mnemonic==='lea') {
                    const m=/^rcx, \[rip ([+-]) 0x([0-9a-f]+)\]$/i.exec(i.opStr);
                    loaded=m?i.next.add((m[1]==='-'?-1:1)*parseInt(m[2],16)):null;
                } else if(i.mnemonic==='mov') {
                    if(/^qword ptr \[rax \+ 0x20\], 0x70$/i.test(i.opStr))validSize=true;
                    const m=/^qword ptr \[rax \+ 0x([0-9a-f]+)\], rcx$/i.exec(i.opStr);
                    if(m&&loaded)table.set(parseInt(m[1],16)-32,loaded);
                    if(/^qword ptr \[rax\], rcx$/i.test(i.opStr)&&loaded)vtable=loaded;
                }
            }
            if(validSize&&vtable&&Array.from({length:13},(_,i)=>8+i*8).every(n=>table.has(n)&&insideCef(table.get(n)))) { descriptor={table,vtable};break; }
        }
        if(!descriptor){discovery='callbackTableUnavailable';scheduleRescan();return;}
        const patternMemory=Memory.alloc(112);patternMemory.writeU64(112);
        for(const [offset,address] of descriptor.table)if(offset>=8&&offset<112)patternMemory.add(offset).writePointer(address);
        const pattern=Array.from(new Uint8Array(patternMemory.readByteArray(112)),x=>x.toString(16).padStart(2,'0')).join(' ');
        const budget=384*1024*1024;
        for(const range of Process.enumerateRanges({protection:'rw-',coalesce:true})) {
            if(scannedBytes>=budget||candidates.length>=256)break;
            if(range.file||range.size<112)continue;
            const size=Math.min(range.size,32*1024*1024,budget-scannedBytes);scannedBytes+=size;
            try { for(const match of Memory.scanSync(range.base,size,pattern)) {
                const p=match.address;
                if(p.sub(8).readPointer().equals(p.sub(32)) && p.sub(32).readPointer().equals(descriptor.vtable) && p.add(112).readS32()>0 && p.add(112).readS32()<1000000)candidates.push(p);
            } } catch {}
        }
        discovery='typedCandidates:'+candidates.length;
        schedule();
        if (!posted || !candidates.length) scheduleRescan();
    } catch(e) { discovery='unavailable:'+String(e); scheduleRescan(); }
}
function scheduleRescan() {
    if (!cachedContext.isNull() || stopped || retryTimer || rescanAttempts >= 6) return;
    rescanAttempts++;
    retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cachedContext.isNull() || stopped) return;
        if (!posted && !runner.isNull()) { release(runner); runner = ptr(0); }
        discoverContexts();
    }, 2000);
}
function evaluate(context) {
    let value = ptr(0), exception = ptr(0), text = ptr(0);
    try {
        const contextSize = context.readU64().toNumber();
        if (contextSize !== 112 && (!force || contextSize < 112 || contextSize > 512)) throw new Error('CEF context ABI mismatch');
        if (!new NativeFunction(context.add(48).readPointer(), 'int', ['pointer'])(context)) return false;
        last = Date.now();
        const commands = pending.splice(0), resolver = resolvePlayerModules.toString(), code = string('JSON.stringify((function(){const resolvePlayerModules=' + resolver + ';return (' + collect.toString() + ')(' + JSON.stringify(commands) + ',' + stopRequested + ');})())'), url = string('jap-external-player');
        const output = Memory.alloc(8), error = Memory.alloc(8); output.writePointer(ptr(0)); error.writePointer(ptr(0));
        const ok = new NativeFunction(context.add(104).readPointer(), 'int', ['pointer', 'pointer', 'pointer', 'int', 'pointer', 'pointer'])(context, code.p, url.p, 1, output, error);
        value = output.readPointer(); exception = error.readPointer();
        if (!ok || value.isNull()) throw new Error('读取播放器状态失败');
        text = new NativeFunction(value.add(192).readPointer(), 'pointer', ['pointer'])(value);
        if (text.isNull()) throw new Error('播放器状态不是字符串');
        const size = text.add(8).readU64().toNumber(); if (size > 1024 * 1024) throw new Error('播放器状态超出预算');
        const json = text.readPointer().readUtf16String(size), parsed = JSON.parse(json);
        if (!parsed.found) pending.unshift(...commands);
        if (json !== previous) { previous = json; send({ event: 'snapshot', value: parsed }); }
        if (stopRequested && parsed.found) stopped = true;
        return !!parsed.found;
    } catch (e) { if (errors.length < 10) { errors.push(String(e)); send({ event: 'error', message: String(e) }); } }
    finally { if (!text.isNull()) freeString(text); release(value); release(exception); }
    return false;
}
function keepContext(context) {
    if (!cachedContext.isNull()) return;
    const target = new NativeFunction(context.add(40).readPointer(), 'pointer', ['pointer'])(context);
    if (target.isNull() || target.readU64().toNumber() !== 80) { release(target); throw new Error('CEF task runner ABI mismatch'); }
    new NativeFunction(context.add(8).readPointer(), 'void', ['pointer'])(context);
    const remembered=rememberedContext();
    if(!remembered.equals(context)) {
        new NativeFunction(context.add(8).readPointer(), 'void', ['pointer'])(context);
        if(setEnvironment(cacheName,Memory.allocUtf16String(context.toString())))release(remembered);
        else release(context);
    }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    rescanAttempts = 0; rememberedTried = false;
    release(runner); cachedContext = context; runner = target;
}
function releaseContext() {
    // Called by the task on its owning renderer thread, after leaving V8.
    release(cachedContext); release(runner); cachedContext = runner = ptr(0);
}
function callback(type, args, fn) { const c = new NativeCallback(fn, type, args); callbacks.push(c); return c; }
function retainTask() { refs++; if (refs === 2) Script.pin(); }
task.writeU64(48);
task.add(8).writePointer(callback('void', ['pointer'], retainTask));
task.add(16).writePointer(callback('int', ['pointer'], () => { refs--; if (refs === 1) Script.unpin(); return refs === 0 ? 1 : 0; }));
task.add(24).writePointer(callback('int', ['pointer'], () => refs === 1 ? 1 : 0));
task.add(32).writePointer(callback('int', ['pointer'], () => refs > 0 ? 1 : 0));
task.add(40).writePointer(callback('void', ['pointer'], () => {
    busy = true;
    let entered = false;
    try {
        if (cachedContext.isNull()) {
            // Acquire and inspect typed live objects only on the owning CEF
            // render thread. No page content or unrelated memory is exported.
            for(const context of candidates.splice(0)) {
                let held=false, target=ptr(0), scope=false;
                try {
                    if(context.add(112).readS32()<1)continue;
                    new NativeFunction(context.add(8).readPointer(),'void',['pointer'])(context);held=true;
                    target=new NativeFunction(context.add(40).readPointer(),'pointer',['pointer'])(context);
                    if(target.isNull()||target.readU64().toNumber()!==80||!new NativeFunction(target.add(48).readPointer(),'int',['pointer'])(target))continue;
                    scope=!!new NativeFunction(context.add(80).readPointer(),'int',['pointer'])(context);
                    if(scope&&evaluate(context)){keepContext(context);discovery='typedContext';break;}
                } catch(e) { discovery='candidateUnavailable:'+String(e); }
                finally { if(scope)new NativeFunction(context.add(88).readPointer(),'int',['pointer'])(context);release(target);if(held)release(context); }
            }
            return;
        }
        entered = !!new NativeFunction(cachedContext.add(80).readPointer(), 'int', ['pointer'])(cachedContext);
        if (entered) evaluate(cachedContext);
        else if (stopRequested) stopped = true;
    } finally {
        if (entered) new NativeFunction(cachedContext.add(88).readPointer(), 'int', ['pointer'])(cachedContext);
        if (stopped) releaseContext();
        busy = false; posted = false;
        if (cachedContext.isNull() && !stopped) scheduleRescan();
    }
}));
function schedule() {
    // GetTaskRunner is callable from any renderer-process thread. Use the
    // context's runner instead of an integer CefThreadId, whose enum changes
    // between builds and can silently return null on an idle renderer.
    if(runner.isNull()&&candidates.length&&!stopped) {
        for(const context of candidates) {
            try {
                const target=new NativeFunction(context.add(40).readPointer(),'pointer',['pointer'])(context);
                if(!target.isNull()&&target.readU64().toNumber()===80){runner=target;break;}
                release(target);
            }catch{}
        }
    }
    if (runner.isNull() || (cachedContext.isNull()&&!candidates.length) || posted || stopped || busy) return;
    posted = true;
    // The C API consumes one task reference per PostTask invocation. Keep our
    // reusable baseline reference separate from the reference being passed in.
    retainTask();
    const ok = new NativeFunction(runner.add(64).readPointer(), 'int', ['pointer', 'pointer'])(runner, task);
    if (!ok) { posted = false; send({ event: 'error', message: 'CEF 控制任务投递失败' }); }
}
// Bootstrap from any native V8 value, then retain the verified main context and
// actively post tasks. An idle/paused/minimized page needs no mouse event.
for (const name of ['string','int','uint','double','bool','object','array','function']) {
    const address = cef.findExportByName('cef_v8value_create_' + name);
    if (!address) continue;
    hooks.push(Interceptor.attach(address, { onEnter() {
        if (!cachedContext.isNull() || busy || stopped) return;
        busy = true; let context = ptr(0);
        try { if (!inContext()) return; context = getContext(); if (!context.isNull() && evaluate(context)) keepContext(context); }
        finally { release(context); busy = false; }
    } }));
}
const timer = setInterval(schedule, 200);
setTimeout(discoverContexts,500);
rpc.exports = {
    command(value) {
        if (stopped || pending.length >= 16 || !['pause','resume','next','previous','seek','devices','device','playIndex','repeatOff','repeatAll','repeatOne','shuffleOn','shuffleOff'].includes(value.action)) throw new Error('控制指令无效或队列已满');
        if (value.action === 'seek' && (!Number.isFinite(value.positionMs) || value.positionMs < 0)) throw new Error('无效跳转位置');
        if (value.action === 'playIndex' && (!Number.isInteger(value.positionMs) || value.positionMs < 0 || value.positionMs >= 2000)) throw new Error('无效队列位置');
        const id = ++sequence; pending.push({ ...value, id }); schedule(); return id;
    },
    snapshot() { return { stopped, errors, initialized: !cachedContext.isNull(), posted, taskReferences: refs, discovery, scannedBytes, retryPending: !!retryTimer, rescanAttempts }; },
    async stop() {
        stopRequested = true;
        clearInterval(timer);
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        schedule(); const end = Date.now() + 4000;
        while ((!stopped || refs > 1) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
        if (refs > 1) throw new Error('CEF 控制任务仍在执行，暂未卸下 Hook');
        if(cachedContext.isNull()){release(runner);runner=ptr(0);}
        for (const h of hooks) h.detach(); stopped = true;
    }
};
