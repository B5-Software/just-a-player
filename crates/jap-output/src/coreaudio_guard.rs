//! RAII Hog ownership and physical format negotiation/verification. Only our selected device is changed.
use crate::{OutputError, Result};
use jap_core::{SampleFormat, StreamConfig};
use std::{
    ffi::{CString, c_void},
    mem::size_of,
    ptr,
    thread::sleep,
    time::{Duration, Instant},
};
#[repr(C)]
struct Address {
    selector: u32,
    scope: u32,
    element: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct Asbd {
    rate: f64,
    format: u32,
    flags: u32,
    packet_bytes: u32,
    frames_per_packet: u32,
    frame_bytes: u32,
    channels: u32,
    bits: u32,
    reserved: u32,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct ValueRange {
    min: f64,
    max: f64,
}
#[repr(C)]
#[derive(Clone, Copy, Default)]
struct StreamRangedDescription {
    format: Asbd,
    rate_range: ValueRange,
}
#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
    fn AudioObjectGetPropertyDataSize(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    fn AudioObjectGetPropertyData(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
    fn AudioObjectSetPropertyData(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: u32,
        data: *const c_void,
    ) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFStringCreateWithCString(
        allocator: *const c_void,
        text: *const i8,
        encoding: u32,
    ) -> *const c_void;
    fn CFRelease(value: *const c_void);
}
const LPCM: u32 = u32::from_be_bytes(*b"lpcm");
const GLOB: u32 = u32::from_be_bytes(*b"glob");
const OUTP: u32 = u32::from_be_bytes(*b"outp");
const PFT: u32 = u32::from_be_bytes(*b"pft ");
const PFTA: u32 = u32::from_be_bytes(*b"pfta");
const OINK: u32 = u32::from_be_bytes(*b"oink");
const STM: u32 = u32::from_be_bytes(*b"stm#");
const UIDD: u32 = u32::from_be_bytes(*b"uidd");

fn address(selector: u32, scope: u32) -> Address {
    Address {
        selector,
        scope,
        element: 0,
    }
}
fn get<T: Default>(object: u32, selector: u32, scope: u32) -> Result<T> {
    let mut value = T::default();
    let mut size = size_of::<T>() as u32;
    // SAFETY: callers use the CoreAudio type corresponding to this property.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            &address(selector, scope),
            0,
            ptr::null(),
            &mut size,
            (&mut value as *mut T).cast(),
        )
    };
    if status != 0 || size != size_of::<T>() as u32 {
        return Err(OutputError::Backend(format!(
            "CoreAudio 属性查询失败 {status}"
        )));
    }
    Ok(value)
}
fn get_vec<T: Default + Clone>(object: u32, selector: u32, scope: u32) -> Result<Vec<T>> {
    let addr = address(selector, scope);
    let mut size = 0u32;
    // SAFETY: queries required byte length for an array-valued CoreAudio property.
    let status =
        unsafe { AudioObjectGetPropertyDataSize(object, &addr, 0, ptr::null(), &mut size) };
    if status != 0 || size == 0 {
        return Err(OutputError::Backend(format!(
            "CoreAudio 属性长度查询失败 {status}"
        )));
    }
    let count = size as usize / size_of::<T>();
    if count == 0 {
        return Ok(Vec::new());
    }
    let mut values = vec![T::default(); count];
    let mut out_size = (count * size_of::<T>()) as u32;
    // SAFETY: `values` holds `count` elements matching the queried CoreAudio property layout.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            &addr,
            0,
            ptr::null(),
            &mut out_size,
            values.as_mut_ptr().cast(),
        )
    };
    if status != 0 {
        return Err(OutputError::Backend(format!(
            "CoreAudio 数组属性查询失败 {status}"
        )));
    }
    values.truncate(out_size as usize / size_of::<T>());
    Ok(values)
}
fn set<T>(object: u32, selector: u32, value: &T) -> Result<()> {
    // SAFETY: value lives for the synchronous property operation, and has the property's ABI type.
    let status = unsafe {
        AudioObjectSetPropertyData(
            object,
            &address(selector, GLOB),
            0,
            ptr::null(),
            size_of::<T>() as u32,
            (value as *const T).cast(),
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(OutputError::Backend(format!(
            "CoreAudio 属性设置失败 {status}"
        )))
    }
}
fn translate_uid(uid: &str) -> Result<u32> {
    let uid = CString::new(uid).map_err(|_| OutputError::DeviceNotFound)?;
    // SAFETY: CF retains a copy of the terminated UTF-8 UID; release it after translation.
    let cf = unsafe { CFStringCreateWithCString(ptr::null(), uid.as_ptr(), 0x08000100) };
    if cf.is_null() {
        return Err(OutputError::DeviceNotFound);
    }
    let mut device = 0u32;
    let mut size = 4;
    // kAudioHardwarePropertyTranslateUIDToDevice uses a CFStringRef qualifier.
    let status = unsafe {
        AudioObjectGetPropertyData(
            1,
            &address(UIDD, GLOB),
            size_of::<*const c_void>() as u32,
            (&cf as *const *const c_void).cast(),
            &mut size,
            (&mut device as *mut u32).cast(),
        )
    };
    unsafe { CFRelease(cf) };
    if status != 0 || device == 0 {
        return Err(OutputError::DeviceNotFound);
    }
    Ok(device)
}
fn primary_output_stream(device: u32) -> Result<u32> {
    let streams: Vec<u32> = get_vec(device, STM, OUTP)?;
    streams
        .into_iter()
        .next()
        .ok_or(OutputError::DeviceNotFound)
}
fn asbd_sample_format(asbd: Asbd) -> Option<SampleFormat> {
    if asbd.format != LPCM || asbd.channels == 0 {
        return None;
    }
    let is_float = asbd.flags & 1 != 0;
    let bytes_per_channel = asbd.frame_bytes / asbd.channels;
    if is_float {
        match asbd.bits {
            32 => Some(SampleFormat::F32),
            64 => Some(SampleFormat::F64),
            _ => None,
        }
    } else {
        match (asbd.bits, bytes_per_channel) {
            (16, 2) => Some(SampleFormat::I16),
            (24, 3) => Some(SampleFormat::I24Packed),
            (24, 4) => Some(SampleFormat::I24In32),
            (32, 4) => Some(SampleFormat::I32),
            _ => None,
        }
    }
}
/// Query the device's true hardware physical formats (`kAudioStreamPropertyAvailablePhysicalFormats`).
pub(crate) fn probe_physical_formats(uid: &str) -> Result<Vec<StreamConfig>> {
    let device = translate_uid(uid)?;
    let stream = primary_output_stream(device)?;
    let available: Vec<StreamRangedDescription> = get_vec(stream, PFTA, GLOB)?;
    let mut formats = Vec::new();
    const RATES: [u32; 10] = [
        44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000, 705600, 768000,
    ];
    for entry in available {
        let Some(format) = asbd_sample_format(entry.format) else {
            continue;
        };
        let Ok(channels) = u16::try_from(entry.format.channels) else {
            continue;
        };
        for rate in RATES {
            let r = f64::from(rate);
            if r + 0.5 >= entry.rate_range.min && r - 0.5 <= entry.rate_range.max {
                let config = StreamConfig {
                    sample_rate: rate,
                    channels,
                    format,
                };
                if !formats.contains(&config) {
                    formats.push(config);
                }
            }
        }
    }
    Ok(formats)
}
pub(crate) struct HogGuard {
    device: u32,
    stream: u32,
    original: Asbd,
}
impl HogGuard {
    pub(crate) fn acquire(uid: &str) -> Result<Self> {
        let device = translate_uid(uid)?;
        let owner: i32 = get(device, OINK, GLOB)?;
        let pid = std::process::id() as i32;
        if owner != -1 && owner != pid {
            return Err(OutputError::DeviceBusy);
        }
        let stream = primary_output_stream(device)?;
        let original: Asbd = get(stream, PFT, GLOB)?;
        let guard = Self {
            device,
            stream,
            original,
        };
        set(device, OINK, &pid)?;
        let owner: i32 = get(device, OINK, GLOB)?;
        if owner != pid {
            return Err(OutputError::DeviceBusy);
        }
        Ok(guard)
    }
    /// Switch the stream's physical format to match `config` and wait for hardware clock lock.
    pub(crate) fn set_physical_format(&self, config: StreamConfig) -> Result<()> {
        let available: Vec<StreamRangedDescription> = get_vec(self.stream, PFTA, GLOB)?;
        let target_rate = f64::from(config.sample_rate);
        let want_float = config.format.is_float();
        let want_bits = config.format.valid_bits();
        // Prefer an exact bit-depth & container match; fall back to a wider lossless container of the same family.
        let best = available
            .into_iter()
            .filter(|entry| {
                entry.format.format == LPCM
                    && entry.format.channels == u32::from(config.channels)
                    && (entry.format.flags & 1 != 0) == want_float
                    && entry.format.bits >= want_bits
                    && target_rate + 0.5 >= entry.rate_range.min
                    && target_rate - 0.5 <= entry.rate_range.max
            })
            .min_by_key(|entry| {
                let exact_format = asbd_sample_format(entry.format) != Some(config.format);
                let extra_bits = entry.format.bits.saturating_sub(want_bits);
                (exact_format, extra_bits)
            })
            .ok_or_else(|| {
                OutputError::UnsupportedFormat("设备物理流不支持该采样率/位深".into())
            })?;
        let mut target = best.format;
        target.rate = target_rate;
        if self.accepts(config) {
            return Ok(());
        }
        set(self.stream, PFT, &target)?;
        let deadline = Instant::now() + Duration::from_millis(600);
        while !self.accepts(config) && Instant::now() < deadline {
            sleep(Duration::from_millis(15));
        }
        if self.accepts(config) {
            Ok(())
        } else {
            Err(OutputError::UnsupportedFormat(
                "硬件未能锁定到请求的物理采样率/位深".into(),
            ))
        }
    }
    pub(crate) fn accepts(&self, config: StreamConfig) -> bool {
        let Ok(physical) = get::<Asbd>(self.stream, PFT, GLOB) else {
            return false;
        };
        let float = physical.flags & 1 != 0;
        physical.format == LPCM
            && (physical.rate - config.sample_rate as f64).abs() < 0.5
            && physical.channels == config.channels as u32
            && physical.bits >= config.format.valid_bits()
            && float == config.format.is_float()
    }
}
impl Drop for HogGuard {
    fn drop(&mut self) {
        let pid = std::process::id() as i32;
        if get::<i32>(self.device, OINK, GLOB).ok() == Some(pid) {
            let _ = set(self.stream, PFT, &self.original);
            let _ = set(self.device, OINK, &-1i32);
        }
    }
}
