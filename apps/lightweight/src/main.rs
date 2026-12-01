#![cfg_attr(
    all(target_os = "windows", not(debug_assertions)),
    windows_subsystem = "windows"
)]

#[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
mod desktop;
#[cfg(any(windows, target_os = "macos"))]
mod external;
#[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
mod media;
#[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
mod shared;
#[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
mod software;
#[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
mod tray;

fn main() -> anyhow::Result<()> {
    #[cfg(all(not(target_os = "android"), not(target_env = "ohos")))]
    desktop::run()?;
    Ok(())
}
