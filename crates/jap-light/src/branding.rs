//! Shared application artwork for all native frontends and OS surfaces.
use crate::egui;
pub const PNG: &[u8] = include_bytes!("../../../apps/desktop/build/icon.png");
pub fn rgba(size: u32) -> Vec<u8> {
    let mut image = image::load_from_memory(PNG)
        .expect("bundled application icon")
        .resize_exact(size, size, image::imageops::FilterType::Lanczos3)
        .into_rgba8();
    let radius = size as f32 * 0.23;
    for (x, y, pixel) in image.enumerate_pixels_mut() {
        let (x, y) = (x as f32 + 0.5, y as f32 + 0.5);
        let dx = (radius - x).max(x - (size as f32 - radius)).max(0.);
        let dy = (radius - y).max(y - (size as f32 - radius)).max(0.);
        let coverage = (radius + 0.5 - dx.hypot(dy)).clamp(0., 1.);
        pixel.0[3] = (pixel.0[3] as f32 * coverage).round() as u8;
    }
    image.into_raw()
}
/// Monochrome rounded-bar glyph for macOS menu bar template icons.
pub fn macos_tray_rgba(size: u32) -> Vec<u8> {
    let mut out = vec![0u8; (size * size * 4) as usize];
    let bars = [
        (0.25_f32, 0.36_f32),
        (0.50_f32, 0.72_f32),
        (0.75_f32, 0.52_f32),
    ];
    let half_w = 0.082_f32;
    let cap_r = half_w;
    let aa = 1.0_f32 / size as f32;
    for y in 0..size {
        let ny = (y as f32 + 0.5) / size as f32;
        for x in 0..size {
            let nx = (x as f32 + 0.5) / size as f32;
            let mut coverage = 0.0_f32;
            for (bx, bh) in bars {
                let qx = (nx - bx).abs() - half_w + cap_r;
                let qy = (ny - 0.5).abs() - bh * 0.5 + cap_r;
                let sd = qx.max(0.0).hypot(qy.max(0.0)) + qx.max(qy).min(0.0) - cap_r;
                coverage = coverage.max((0.5 - sd / aa).clamp(0.0, 1.0));
            }
            if coverage > 0.0 {
                let idx = ((y * size + x) * 4) as usize;
                out[idx + 3] = (coverage * 255.0).round() as u8;
            }
        }
    }
    out
}
pub fn icon(ui: &mut egui::Ui, size: f32) {
    let id = egui::Id::new("just-a-player-artwork");
    let texture = ui
        .ctx()
        .data_mut(|d| d.get_temp::<egui::TextureHandle>(id))
        .unwrap_or_else(|| {
            let pixels = rgba(128);
            let texture = ui.ctx().load_texture(
                "Just A Player icon",
                egui::ColorImage::from_rgba_unmultiplied([128, 128], &pixels),
                egui::TextureOptions::LINEAR,
            );
            ui.ctx().data_mut(|d| d.insert_temp(id, texture.clone()));
            texture
        });
    ui.add(egui::Image::new((texture.id(), egui::vec2(size, size))));
}
