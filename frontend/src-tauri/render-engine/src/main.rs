use gstreamer as gst;
use gstreamer_base as gst_base;
use gstreamer_controller as gst_controller;
use gstreamer_controller::prelude::*;
use gstreamer_editing_services as ges;
use gstreamer_editing_services::prelude::*;
use gstreamer_pbutils::{self as pbutils, ElementProperties, ElementPropertiesMapItem};
use gstreamer_video as gst_video;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io,
    path::{Path, PathBuf},
    process,
    sync::{Arc, Mutex},
};
use url::Url;

mod limits;
mod motion;
mod retime;
mod thumbnails;

mod film_fx {
    use super::{gst, gst_base, gst_video};
    use gst::glib;
    use gst::glib::subclass::prelude::*;
    use gst::param_spec::GstParamSpecBuilderExt;
    use gst::prelude::*;
    use gst::subclass::prelude::*;
    use gst_base::prelude::BaseTransformExtManual;
    use gst_base::subclass::prelude::*;
    use gst_video::subclass::prelude::*;
    use gst_video::VideoFrameExt;
    use std::sync::{Mutex, OnceLock};

    #[derive(Default)]
    pub struct VdotFilmFx {
        mode: Mutex<String>,
        amount: Mutex<f64>,
        angle: Mutex<f64>,
        sigma: Mutex<f64>,
        scale_x: Mutex<f64>,
        scale_y: Mutex<f64>,
        scratch: Mutex<(Vec<u8>, Vec<u8>)>,
    }

    /// Runs `work(y, row)` over every row, split across the CPU cores.
    fn for_each_row<F>(data: &mut [u8], stride: usize, height: usize, work: F)
    where
        F: Fn(usize, &mut [u8]) + Sync,
    {
        for_each_band(data, stride, height, |first, band| {
            for (index, row) in band.chunks_mut(stride).enumerate() {
                work(first + index, row);
            }
        });
    }

    /// Runs `work(first_row, rows)` over contiguous bands of rows in parallel.
    fn for_each_band<F>(data: &mut [u8], stride: usize, height: usize, work: F)
    where
        F: Fn(usize, &mut [u8]) + Sync,
    {
        let threads = crate::limits::threads().clamp(1, 16);
        let rows = height.div_ceil(threads).max(1);
        let used = data.len().min(stride * height);
        std::thread::scope(|scope| {
            for (index, band) in data[..used].chunks_mut(stride * rows).enumerate() {
                let work = &work;
                scope.spawn(move || work(index * rows, band));
            }
        });
    }

    /// Radii of three box blurs whose combination approximates a Gaussian.
    fn box_radii(sigma: f64) -> [usize; 3] {
        let ideal = (4.0 * sigma * sigma + 1.0).sqrt();
        let mut low = ideal.floor() as i64;
        if low % 2 == 0 {
            low -= 1;
        }
        let low = low.max(1);
        let small = ((12.0 * sigma * sigma - (3 * low * low + 12 * low + 9) as f64)
            / (-4 * low - 4) as f64)
            .round() as i64;
        let radius = |index: i64| ((if index < small { low } else { low + 2 }) / 2) as usize;
        [radius(0), radius(1), radius(2)]
    }

    fn blur_rows(source: &[u8], target: &mut [u8], row_bytes: usize, height: usize, radius: usize) {
        let width = row_bytes / 4;
        let window = (2 * radius + 1) as u32;
        for_each_row(target, row_bytes, height, |y, out| {
            let row = &source[y * row_bytes..(y + 1) * row_bytes];
            let mut sums = [0u32; 4];
            for offset in 0..=2 * radius {
                let x = offset.saturating_sub(radius).min(width - 1);
                for channel in 0..4 {
                    sums[channel] += row[x * 4 + channel] as u32;
                }
            }
            for x in 0..width {
                let entering = (x + radius + 1).min(width - 1) * 4;
                let leaving = x.saturating_sub(radius) * 4;
                for channel in 0..4 {
                    out[x * 4 + channel] = ((sums[channel] + window / 2) / window) as u8;
                    sums[channel] = sums[channel] + row[entering + channel] as u32
                        - row[leaving + channel] as u32;
                }
            }
        });
    }

    fn blur_columns(source: &[u8], target: &mut [u8], row_bytes: usize, height: usize, radius: usize) {
        let window = (2 * radius + 1) as u32;
        let row = |y: usize| &source[y * row_bytes..(y + 1) * row_bytes];
        for_each_band(target, row_bytes, height, |first, band| {
            let mut sums = vec![0u32; row_bytes];
            for offset in 0..=2 * radius {
                let y = (first + offset).saturating_sub(radius).min(height - 1);
                for (sum, value) in sums.iter_mut().zip(row(y)) {
                    *sum += *value as u32;
                }
            }
            for (index, out) in band.chunks_mut(row_bytes).enumerate() {
                let y = first + index;
                let entering = row((y + radius + 1).min(height - 1));
                let leaving = row(y.saturating_sub(radius));
                for (((value, sum), add), remove) in
                    out.iter_mut().zip(&mut sums).zip(entering).zip(leaving)
                {
                    *value = ((*sum + window / 2) / window) as u8;
                    *sum = *sum + *add as u32 - *remove as u32;
                }
            }
        });
    }

    #[glib::object_subclass]
    impl ObjectSubclass for VdotFilmFx {
        const NAME: &'static str = "GstVdotFilmFx";
        type Type = super::VdotFilmFx;
        type ParentType = gst_video::VideoFilter;
    }

    impl ObjectImpl for VdotFilmFx {
        fn properties() -> &'static [glib::ParamSpec] {
            static PROPERTIES: OnceLock<Vec<glib::ParamSpec>> = OnceLock::new();
            PROPERTIES.get_or_init(|| {
                vec![
                    glib::ParamSpecString::builder("mode")
                        .default_value(Some("invert"))
                        .build(),
                    glib::ParamSpecDouble::builder("amount")
                        .minimum(0.0)
                        .maximum(1.0)
                        .default_value(0.0)
                        .controllable()
                        .build(),
                    glib::ParamSpecDouble::builder("angle")
                        .minimum(-360.0)
                        .maximum(360.0)
                        .default_value(0.0)
                        .build(),
                    glib::ParamSpecDouble::builder("sigma")
                        .minimum(0.0)
                        .maximum(1000.0)
                        .default_value(0.0)
                        .controllable()
                        .build(),
                    glib::ParamSpecDouble::builder("scale-x")
                        .minimum(0.0001)
                        .maximum(1.0)
                        .default_value(1.0)
                        .construct()
                        .build(),
                    glib::ParamSpecDouble::builder("scale-y")
                        .minimum(0.0001)
                        .maximum(1.0)
                        .default_value(1.0)
                        .construct()
                        .build(),
                ]
            })
        }

        fn set_property(&self, _id: usize, value: &glib::Value, pspec: &glib::ParamSpec) {
            match pspec.name() {
                "mode" => {
                    *self.mode.lock().expect("film effect mode lock poisoned") =
                        value.get().expect("mode property must be a string");
                }
                "amount" => {
                    *self.amount.lock().expect("film effect amount lock poisoned") =
                        value.get().expect("amount property must be a number");
                }
                "angle" => {
                    *self.angle.lock().expect("film effect angle lock poisoned") =
                        value.get().expect("angle property must be a number");
                }
                "sigma" => {
                    *self.sigma.lock().expect("film effect sigma lock poisoned") =
                        value.get().expect("sigma property must be a number");
                }
                "scale-x" => {
                    *self.scale_x.lock().expect("film effect scale-x lock poisoned") =
                        value.get().expect("scale-x property must be a number");
                }
                "scale-y" => {
                    *self.scale_y.lock().expect("film effect scale-y lock poisoned") =
                        value.get().expect("scale-y property must be a number");
                }
                _ => unreachable!("unknown film effect property"),
            }
        }

        fn property(&self, _id: usize, pspec: &glib::ParamSpec) -> glib::Value {
            match pspec.name() {
                "mode" => self
                    .mode
                    .lock()
                    .expect("film effect mode lock poisoned")
                    .to_value(),
                "amount" => self
                    .amount
                    .lock()
                    .expect("film effect amount lock poisoned")
                    .to_value(),
                "angle" => self
                    .angle
                    .lock()
                    .expect("film effect angle lock poisoned")
                    .to_value(),
                "sigma" => self
                    .sigma
                    .lock()
                    .expect("film effect sigma lock poisoned")
                    .to_value(),
                "scale-x" => self
                    .scale_x
                    .lock()
                    .expect("film effect scale-x lock poisoned")
                    .to_value(),
                "scale-y" => self
                    .scale_y
                    .lock()
                    .expect("film effect scale-y lock poisoned")
                    .to_value(),
                _ => unreachable!("unknown film effect property"),
            }
        }
    }

    impl GstObjectImpl for VdotFilmFx {}

    impl ElementImpl for VdotFilmFx {
        fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
            static METADATA: OnceLock<gst::subclass::ElementMetadata> = OnceLock::new();
            Some(METADATA.get_or_init(|| {
                gst::subclass::ElementMetadata::new(
                    "vDot film effects",
                    "Filter/Effect/Video",
                    "Applies vDot's in-place vignette and invert effects",
                    "vDot",
                )
            }))
        }

        fn pad_templates() -> &'static [gst::PadTemplate] {
            static PAD_TEMPLATES: OnceLock<Vec<gst::PadTemplate>> = OnceLock::new();
            PAD_TEMPLATES.get_or_init(|| {
                let caps = gst::Caps::builder("video/x-raw")
                    .field("format", "RGBA")
                    .build();
                ["sink", "src"]
                    .into_iter()
                    .map(|name| {
                        gst::PadTemplate::new(
                            name,
                            if name == "sink" {
                                gst::PadDirection::Sink
                            } else {
                                gst::PadDirection::Src
                            },
                            gst::PadPresence::Always,
                            &caps,
                        )
                        .expect("valid vDot film effect pad template")
                    })
                    .collect()
            })
        }
    }

    impl BaseTransformImpl for VdotFilmFx {
        const MODE: gst_base::subclass::BaseTransformMode =
            gst_base::subclass::BaseTransformMode::AlwaysInPlace;
        const PASSTHROUGH_ON_SAME_CAPS: bool = false;
        const TRANSFORM_IP_ON_PASSTHROUGH: bool = false;

        /// Applies keyframed properties for this frame; without this, animated values
        /// attached through a control binding are never read.
        fn before_transform(&self, inbuf: &gst::BufferRef) {
            let element = self.obj();
            let stream_time = element
                .segment()
                .downcast::<gst::ClockTime>()
                .ok()
                .and_then(|segment| segment.to_stream_time(inbuf.pts()));
            if let Some(stream_time) = stream_time {
                let _ = element.sync_values(stream_time);
            }
        }
    }

    impl VideoFilterImpl for VdotFilmFx {
        fn transform_frame_ip(
            &self,
            frame: &mut gst_video::VideoFrameRef<&mut gst::BufferRef>,
        ) -> Result<gst::FlowSuccess, gst::FlowError> {
            let mode = self.mode.lock().map_err(|_| gst::FlowError::Error)?.clone();
            let amount = *self.amount.lock().map_err(|_| gst::FlowError::Error)?;
            let angle = *self.angle.lock().map_err(|_| gst::FlowError::Error)?;
            let sigma = *self.sigma.lock().map_err(|_| gst::FlowError::Error)?;
            let scale_x = *self.scale_x.lock().map_err(|_| gst::FlowError::Error)?;
            let scale_y = *self.scale_y.lock().map_err(|_| gst::FlowError::Error)?;
            let idle = match mode.as_str() {
                "rotate" => angle.abs() < 0.0001,
                "blur" => sigma < 0.3,
                _ => amount <= 0.0,
            };
            if idle {
                return Ok(gst::FlowSuccess::Ok);
            }

            let width = frame.width() as usize;
            let height = frame.height() as usize;
            let stride = *frame.plane_stride().first().ok_or(gst::FlowError::Error)?;
            if stride <= 0 || width == 0 || height == 0 {
                return Err(gst::FlowError::Error);
            }
            let stride = stride as usize;
            let data = frame
                .plane_data_mut(0)
                .map_err(|_| gst::FlowError::Error)?;
            let row_bytes = width.checked_mul(4).ok_or(gst::FlowError::Error)?;
            if stride < row_bytes || data.len() < stride.saturating_mul(height) {
                return Err(gst::FlowError::Error);
            }

            match mode.as_str() {
                "invert" | "blackfade" | "whitefade" => {
                    // These map each colour value independently, so a lookup table is enough.
                    let mut table = [0u8; 256];
                    for (index, entry) in table.iter_mut().enumerate() {
                        let original = index as f64;
                        let target = match mode.as_str() {
                            "invert" => 255.0 - original,
                            "blackfade" => 0.0,
                            _ => 255.0,
                        };
                        *entry = (original + (target - original) * amount)
                            .round()
                            .clamp(0.0, 255.0) as u8;
                    }
                    for_each_row(data, stride, height, |_, row| {
                        for pixel in row[..row_bytes].chunks_exact_mut(4) {
                            for channel in &mut pixel[..3] {
                                *channel = table[*channel as usize];
                            }
                        }
                    });
                }
                "vignette" => {
                    let center_x = width as f32 / 2.0;
                    let center_y = height as f32 / 2.0;
                    let radius = width.max(height) as f32 * 0.7;
                    let strength = amount as f32 * 0.8;
                    for_each_row(data, stride, height, |y, row| {
                        let dy = y as f32 + 0.5 - center_y;
                        for (x, pixel) in row[..row_bytes].chunks_exact_mut(4).enumerate() {
                            let dx = x as f32 + 0.5 - center_x;
                            let distance = (dx * dx + dy * dy).sqrt() / radius;
                            let keep = 1.0 - distance.min(1.0) * strength;
                            for channel in &mut pixel[..3] {
                                *channel = (*channel as f32 * keep + 0.5) as u8;
                            }
                        }
                    });
                }
                "blur" => {
                    let mut scratch = self.scratch.lock().map_err(|_| gst::FlowError::Error)?;
                    let (first, second) = &mut *scratch;
                    first.resize(row_bytes * height, 0);
                    second.resize(row_bytes * height, 0);
                    for (target, source) in
                        first.chunks_exact_mut(row_bytes).zip(data.chunks(stride))
                    {
                        target.copy_from_slice(&source[..row_bytes]);
                    }
                    for radius in box_radii(sigma) {
                        if radius > 0 {
                            blur_rows(first, second, row_bytes, height, radius);
                            blur_columns(second, first, row_bytes, height, radius);
                        }
                    }
                    for (source, target) in
                        first.chunks_exact(row_bytes).zip(data.chunks_mut(stride))
                    {
                        target[..row_bytes].copy_from_slice(source);
                    }
                }
                "rotate" => {
                    // Rotates about the centre after scaling by scale-x/scale-y. Pixels that
                    // fall outside the source become transparent.
                    let mut scratch = self.scratch.lock().map_err(|_| gst::FlowError::Error)?;
                    let source = &mut scratch.0;
                    source.resize(data.len(), 0);
                    source.copy_from_slice(data);
                    let source: &[u8] = source;

                    let (sin, cos) = angle.to_radians().sin_cos();
                    let center_x = (width as f64 - 1.0) / 2.0;
                    let center_y = (height as f64 - 1.0) / 2.0;
                    for_each_row(data, stride, height, |y, row| {
                        let dy = y as f64 - center_y;
                        for (x, pixel) in row[..row_bytes].chunks_exact_mut(4).enumerate() {
                            let dx = x as f64 - center_x;
                            let source_x = (cos * dx + sin * dy) / scale_x + center_x;
                            let source_y = (-sin * dx + cos * dy) / scale_y + center_y;
                            if source_x < 0.0
                                || source_y < 0.0
                                || source_x > width as f64 - 1.0
                                || source_y > height as f64 - 1.0
                            {
                                pixel.fill(0);
                                continue;
                            }
                            let x0 = source_x as usize;
                            let y0 = source_y as usize;
                            let x1 = (x0 + 1).min(width - 1);
                            let y1 = (y0 + 1).min(height - 1);
                            let fx = (source_x - x0 as f64) as f32;
                            let fy = (source_y - y0 as f64) as f32;
                            let corners = [
                                (y0 * stride + x0 * 4, (1.0 - fx) * (1.0 - fy)),
                                (y0 * stride + x1 * 4, fx * (1.0 - fy)),
                                (y1 * stride + x0 * 4, (1.0 - fx) * fy),
                                (y1 * stride + x1 * 4, fx * fy),
                            ];
                            // Weight colour by alpha so transparent borders do not darken edges.
                            let mut alpha = 0.0f32;
                            let mut color = [0.0f32; 3];
                            for (offset, weight) in corners {
                                let weight = weight * source[offset + 3] as f32;
                                alpha += weight;
                                for channel in 0..3 {
                                    color[channel] += source[offset + channel] as f32 * weight;
                                }
                            }
                            for channel in 0..3 {
                                pixel[channel] = if alpha > 0.0 {
                                    (color[channel] / alpha + 0.5) as u8
                                } else {
                                    0
                                };
                            }
                            pixel[3] = (alpha + 0.5) as u8;
                        }
                    });
                }
                _ => return Err(gst::FlowError::Error),
            }

            Ok(gst::FlowSuccess::Ok)
        }
    }
}

gst::glib::wrapper! {
    pub struct VdotFilmFx(ObjectSubclass<film_fx::VdotFilmFx>)
        @extends gst_video::VideoFilter, gst_base::BaseTransform, gst::Element, gst::Object;
}

gst::glib::wrapper! {
    pub struct VdotRetime(ObjectSubclass<retime::VdotRetime>)
        @extends gst_base::BaseTransform, gst::Element, gst::Object;
}

fn register_film_fx() -> Result<(), String> {
    if gst::ElementFactory::find("vdotretime").is_none() {
        gst::Element::register(None, "vdotretime", gst::Rank::NONE, VdotRetime::static_type())
            .map_err(|error| format!("Could not register vDot's frame interpolation: {error}"))?;
    }
    if gst::ElementFactory::find("vdotfilmfx").is_none() {
        gst::Element::register(None, "vdotfilmfx", gst::Rank::NONE, VdotFilmFx::static_type())
            .map_err(|error| format!("Could not register vDot's built-in video effects: {error}"))?;
    }
    Ok(())
}

use std::time::Instant;

fn emit(message: Value) {
    println!("{message}");
}

fn fail(message: impl Into<String>) -> ! {
    emit(json!({ "type": "error", "error": message.into() }));
    process::exit(1);
}

fn string_at<'a>(value: &'a Value, key: &str, fallback: &'a str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or(fallback)
}

fn number_at(value: &Value, key: &str, fallback: f64) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(fallback)
}

fn integer_at(value: &Value, key: &str, fallback: u64) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(fallback)
}

fn seconds_to_clock_time(seconds: f64, field: &str) -> Result<gst::ClockTime, String> {
    if !seconds.is_finite() || seconds < 0.0 || seconds > 86_400.0 * 30.0 {
        return Err(format!("{field} must be between 0 and 30 days"));
    }
    Ok(gst::ClockTime::from_nseconds((seconds * 1_000_000_000.0).round() as u64))
}

fn input_path(value: &str) -> Result<PathBuf, String> {
    if let Ok(url) = Url::parse(value) {
        if url.scheme() == "file" {
            return url
                .to_file_path()
                .map_err(|_| format!("Media path could not be decoded: {value}"));
        }
    }
    Ok(PathBuf::from(value))
}

fn file_uri(path: &Path) -> Result<String, String> {
    Url::from_file_path(path)
        .map(|url| url.to_string())
        .map_err(|_| format!("Media path is not a valid file path: {}", path.display()))
}

fn set_child_property<T>(
    clip: &T,
    name: &str,
    value: impl Into<gst::glib::Value>,
) -> Result<(), String>
where
    T: gst::glib::prelude::IsA<ges::TimelineElement> + 'static,
{
    ges::prelude::TimelineElementExtManual::set_child_property(clip, name, value)
        .map_err(|error| format!("Could not apply {name} to clip: {error}"))
}

#[derive(Clone, Copy)]
enum EffectAutomationKind {
    Blur,
    WhiteFade,
}

fn apply_static_effects(
    clip: &ges::UriClip,
    raw: &Value,
    blur_scale: f64,
) -> Result<Vec<(ges::Effect, Vec<Value>, EffectAutomationKind)>, String> {
    let mut blur_transitions = Vec::new();
    let mut white_fade_transitions = Vec::new();
    if let Some(effects) = raw.get("effects").and_then(Value::as_array) {
        for effect in effects {
            let kind = string_at(effect, "type", "");
            let description = match kind {
                // These are rendered by timestamped alpha automation below.
                "fadeIn" | "fadeOut" => continue,
                "blurIn" | "blurOut" => {
                    blur_transitions.push(effect.clone());
                    continue;
                }
                "whiteFadeIn" | "whiteFadeOut" => {
                    white_fade_transitions.push(effect.clone());
                    continue;
                }
                "colorAdjust" => {
                    let brightness = number_at(effect, "brightness", 0.0) / 100.0;
                    let contrast = 1.0 + number_at(effect, "contrast", 0.0) / 100.0;
                    let saturation = 1.0 + number_at(effect, "saturation", 0.0) / 100.0;
                    let hue = number_at(effect, "hue", 0.0) / 180.0;
                    format!(
                        "videobalance brightness={brightness} contrast={contrast} saturation={saturation} hue={hue}"
                    )
                }
                "hueShift" => {
                    let hue = number_at(effect, "hue", 0.0) / 180.0;
                    format!("videobalance hue={hue}")
                }
                // Match the current preview implementation, which represents
                // vibrance as a saturation adjustment.
                "vibrance" => {
                    let saturation = 1.0 + number_at(effect, "saturation", 0.0).clamp(-100.0, 100.0) / 100.0;
                    format!("videobalance saturation={saturation}")
                }
                // Canvas preview currently approximates sharpening with a
                // contrast boost; keep exported output visually consistent.
                "sharpen" => {
                    let amount = number_at(effect, "sharpenAmount", 0.0).clamp(0.0, 100.0);
                    let contrast = 1.0 + amount / 200.0;
                    format!("videobalance contrast={contrast}")
                }
                // Match preview's current distortion look: hue rotation plus
                // a small Gaussian blur. Both are streamed GStreamer effects.
                "distort" => {
                    let amount = number_at(effect, "distortAmount", 0.0).clamp(0.0, 100.0);
                    if amount <= 0.0 {
                        continue;
                    }
                    let degrees = (amount * 3.6).rem_euclid(360.0);
                    let signed_degrees = if degrees > 180.0 { degrees - 360.0 } else { degrees };
                    let hue = signed_degrees / 180.0;
                    let hue_effect = ges::Effect::new(&format!("videobalance hue={hue}"))
                        .map_err(|error| format!("Could not create video effect ‘{kind}’: {error}"))?;
                    clip.add_top_effect(&hue_effect, -1)
                        .map_err(|error| format!("Could not add video effect ‘{kind}’: {error}"))?;

                    let sigma = amount / 20.0 * blur_scale;
                    let blur = ges::Effect::new(&format!("videoconvert ! video/x-raw,format=RGBA ! vdotfilmfx mode=blur sigma={sigma} ! videoconvert"))
                        .map_err(|error| format!("Could not create video effect ‘{kind}’: {error}"))?;
                    clip.add_top_effect(&blur, -1)
                        .map_err(|error| format!("Could not add video effect ‘{kind}’: {error}"))?;
                    continue;
                }
                "extract" => {
                    let amount = number_at(effect, "extractAmount", 100.0).clamp(0.0, 100.0) / 100.0;
                    let saturation = 1.0 - amount;
                    format!("videobalance saturation={saturation}")
                }
                "invert" | "vignette" => {
                    let property = if kind == "invert" {
                        "invertAmount"
                    } else {
                        "vignetteAmount"
                    };
                    let amount = number_at(effect, property, 0.0).clamp(0.0, 100.0) / 100.0;
                    if amount <= 0.0 {
                        continue;
                    }
                    format!(
                        "videoconvert ! video/x-raw,format=RGBA ! vdotfilmfx mode={kind} amount={amount} ! videoconvert"
                    )
                }
                "" => continue,
                unsupported => {
                    return Err(format!(
                        "The Rust renderer does not support the ‘{unsupported}’ effect yet. Remove it or render a copy of the project without that effect."
                    ));
                }
            };

            let gst_effect = ges::Effect::new(&description)
                .map_err(|error| format!("Could not create video effect ‘{kind}’: {error}"))?;
            clip.add_top_effect(&gst_effect, -1)
                .map_err(|error| format!("Could not add video effect ‘{kind}’: {error}"))?;
        }
    }

    let mut automated_effects = Vec::new();
    if !blur_transitions.is_empty() {
        let blur = ges::Effect::new("videoconvert ! video/x-raw,format=RGBA ! vdotfilmfx mode=blur sigma=0 ! videoconvert")
            .map_err(|error| format!("Could not create the Gaussian blur effect: {error}"))?;
        clip.add_top_effect(&blur, -1)
            .map_err(|error| format!("Could not add the Gaussian blur effect: {error}"))?;
        automated_effects.push((blur, blur_transitions, EffectAutomationKind::Blur));
    }
    if !white_fade_transitions.is_empty() {
        let white_fade = ges::Effect::new("videobalance brightness=1.0 saturation=0.0")
            .map_err(|error| format!("Could not create the white fade effect: {error}"))?;
        clip.add_top_effect(&white_fade, -1)
            .map_err(|error| format!("Could not add the white fade effect: {error}"))?;
        automated_effects.push((
            white_fade,
            white_fade_transitions,
            EffectAutomationKind::WhiteFade,
        ));
    }
    Ok(automated_effects)
}

fn blur_sigma(effects: &[Value], clip_start: f64, clip_end: f64, time: f64) -> Result<f64, String> {
    let clip_time = (time - clip_start).max(0.0);
    let clip_duration = (clip_end - clip_start).max(0.0);
    let mut sigma: f64 = 0.0;
    for effect in effects {
        let kind = string_at(effect, "type", "");
        if kind != "blurIn" && kind != "blurOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ blur effect yet."));
        }
        let duration = number_at(effect, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ blur needs a duration greater than zero."));
        }
        let strength = if kind == "blurIn" {
            1.0 - (clip_time / duration).clamp(0.0, 1.0)
        } else {
            ((clip_time - (clip_duration - duration)) / duration).clamp(0.0, 1.0)
        };
        sigma = sigma.max(20.0 * strength);
    }
    Ok(sigma)
}

fn apply_blur_automation(
    effect: &ges::Effect,
    effects: &[Value],
    clip_start: f64,
    clip_end: f64,
    visible_start: f64,
    visible_end: f64,
    source_inpoint: f64,
    source_rate: f64,
    blur_scale: f64,
) -> Result<(), String> {
    let mut timeline_points = vec![visible_start, visible_end];
    for transition in effects {
        let kind = string_at(transition, "type", "");
        if kind != "blurIn" && kind != "blurOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ blur effect yet."));
        }
        let duration = number_at(transition, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ blur needs a duration greater than zero."));
        }
        let edge = if kind == "blurIn" {
            clip_start + duration
        } else {
            clip_end - duration
        };
        if edge > visible_start && edge < visible_end {
            timeline_points.push(edge);
        }
    }
    timeline_points.sort_by(f64::total_cmp);
    timeline_points.dedup_by(|a, b| (*a - *b).abs() < 0.000_001);

    let source = gst_controller::InterpolationControlSource::new();
    source.set_mode(gst_controller::InterpolationMode::Linear);
    for timeline_time in timeline_points {
        let timestamp = source_inpoint + (timeline_time - visible_start) * source_rate;
        let timestamp = seconds_to_clock_time(timestamp, "blur keyframe")?;
        let value = blur_sigma(effects, clip_start, clip_end, timeline_time)? * blur_scale;
        if !source.set(timestamp, value) {
            return Err("Could not set a Gaussian blur keyframe.".to_string());
        }
    }
    if !effect.set_control_source(&source, "sigma", "direct-absolute") {
        return Err("Could not attach the Gaussian blur animation to the clip.".to_string());
    }
    Ok(())
}

fn white_fade_amount(
    effects: &[Value],
    clip_start: f64,
    clip_end: f64,
    time: f64,
) -> Result<f64, String> {
    let clip_time = (time - clip_start).max(0.0);
    let clip_duration = (clip_end - clip_start).max(0.0);
    let mut amount: f64 = 0.0;
    for effect in effects {
        let kind = string_at(effect, "type", "");
        if kind != "whiteFadeIn" && kind != "whiteFadeOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ white fade effect yet."));
        }
        let duration = number_at(effect, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ white fade needs a duration greater than zero."));
        }
        let strength = if kind == "whiteFadeIn" {
            1.0 - (clip_time / duration).clamp(0.0, 1.0)
        } else {
            ((clip_time - (clip_duration - duration)) / duration).clamp(0.0, 1.0)
        };
        amount = amount.max(strength);
    }
    Ok(amount)
}

fn apply_white_fade_automation(
    effect: &ges::Effect,
    effects: &[Value],
    clip_start: f64,
    clip_end: f64,
    visible_start: f64,
    visible_end: f64,
    source_inpoint: f64,
    source_rate: f64,
) -> Result<(), String> {
    let mut timeline_points = vec![visible_start, visible_end];
    for transition in effects {
        let kind = string_at(transition, "type", "");
        if kind != "whiteFadeIn" && kind != "whiteFadeOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ white fade effect yet."));
        }
        let duration = number_at(transition, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ white fade needs a duration greater than zero."));
        }
        let edge = if kind == "whiteFadeIn" {
            clip_start + duration
        } else {
            clip_end - duration
        };
        if edge > visible_start && edge < visible_end {
            timeline_points.push(edge);
        }
    }
    timeline_points.sort_by(f64::total_cmp);
    timeline_points.dedup_by(|a, b| (*a - *b).abs() < 0.000_001);

    let brightness = gst_controller::InterpolationControlSource::new();
    let saturation = gst_controller::InterpolationControlSource::new();
    brightness.set_mode(gst_controller::InterpolationMode::Linear);
    saturation.set_mode(gst_controller::InterpolationMode::Linear);
    for timeline_time in timeline_points {
        let timestamp = source_inpoint + (timeline_time - visible_start) * source_rate;
        let timestamp = seconds_to_clock_time(timestamp, "white fade keyframe")?;
        let amount = white_fade_amount(effects, clip_start, clip_end, timeline_time)?;
        if !brightness.set(timestamp, amount) || !saturation.set(timestamp, 1.0 - amount) {
            return Err("Could not set a white fade keyframe.".to_string());
        }
    }
    if !effect.set_control_source(&brightness, "brightness", "direct-absolute")
        || !effect.set_control_source(&saturation, "saturation", "direct-absolute")
    {
        return Err("Could not attach the white fade animation to the clip.".to_string());
    }
    Ok(())
}

/// Adds the frames that "Frame blending" and "Optical flow" promise. This effect has to be added
/// last: GES runs the last effect first, so it sees source time and the untouched picture. Fades
/// and blurs before it would look like motion.
fn apply_time_interpolation(
    clip: &ges::UriClip,
    speed: f64,
    method: &str,
    frame_rate: i32,
) -> Result<(), String> {
    let optical_flow = match method {
        "frame-blending" => false,
        "optical-flow" => true,
        _ => return Ok(()),
    };
    // Without a speed effect GES repeats or drops frames to reach the export's frame rate before
    // this effect sees them, so clips at normal speed get one that changes nothing.
    if (speed - 1.0).abs() <= 0.0001 {
        let effect = ges::Effect::new("videorate rate=1.0")
            .map_err(|error| format!("Could not create the time interpolation: {error}"))?;
        clip.add_top_effect(&effect, -1)
            .map_err(|error| format!("Could not apply the time interpolation: {error}"))?;
    }
    // Frames per second of source time that become `frame_rate` once the speed is applied.
    let frames = gst::Fraction::new(frame_rate * 10_000, (speed * 10_000.0).round() as i32);
    let effect = ges::Effect::new(&format!(
        "videoconvert ! vdotretime optical-flow={optical_flow} frames={}/{} ! videoconvert",
        frames.numer(),
        frames.denom()
    ))
    .map_err(|error| format!("Could not create the time interpolation: {error}"))?;
    clip.add_top_effect(&effect, -1)
        .map_err(|error| format!("Could not apply the time interpolation: {error}"))?;
    Ok(())
}

fn apply_playback_speed(
    clip: &ges::UriClip,
    speed: f64,
    is_audio_clip: bool,
    apply_audio: bool,
    maintain_audio_pitch: bool,
) -> Result<(), String> {
    if (speed - 1.0).abs() <= 0.0001 {
        return Ok(());
    }
    if !speed.is_finite() || !(0.1..=4.0).contains(&speed) {
        return Err("Playback speed must be between 0.1x and 4x.".to_string());
    }

    let speed = format!("{speed:.6}");
    if !is_audio_clip {
        let effect = ges::Effect::new(&format!("videorate rate={speed}"))
            .map_err(|error| format!("Could not create the video speed effect: {error}"))?;
        clip.add_top_effect(&effect, -1)
            .map_err(|error| format!("Could not apply the video speed effect: {error}"))?;
    }
    if apply_audio {
        let audio_effect = if maintain_audio_pitch {
            format!("pitch tempo={speed}")
        } else {
            format!("pitch rate={speed}")
        };
        let effect = ges::Effect::new(&audio_effect)
            .map_err(|error| format!("Could not create the audio speed effect: {error}"))?;
        clip.add_top_effect(&effect, -1)
            .map_err(|error| format!("Could not apply the audio speed effect: {error}"))?;
    }
    Ok(())
}

/// Upright pixel size of a clip's video, or None when it has no video stream.
fn source_video_size(clip: &ges::UriClip) -> Option<(f64, f64)> {
    let asset = clip.asset()?.downcast::<ges::UriClipAsset>().ok()?;
    let info = asset.info();
    let stream = info.video_streams().into_iter().next()?;
    let par = stream.par();
    let par = if par.numer() > 0 && par.denom() > 0 {
        par.numer() as f64 / par.denom() as f64
    } else {
        1.0
    };
    let (width, height) = (stream.width() as f64 * par, stream.height() as f64);
    if width < 1.0 || height < 1.0 {
        return None;
    }
    let sideways = stream.tags().is_some_and(|tags| {
        tags.get::<gst::tags::ImageOrientation>()
            .is_some_and(|value| value.get().contains("90") || value.get().contains("270"))
    });
    Some(if sideways { (height, width) } else { (width, height) })
}

/// Places a clip like the preview canvas does: `drawn` is its size before user transforms,
/// centred in the output, then moved, rotated and scaled about its own centre.
fn apply_clip_layout<T>(
    clip: &T,
    source: (f64, f64),
    drawn: (f64, f64),
    output: (f64, f64),
    transform: Option<&Value>,
    offset_scale: f64,
) -> Result<(), String>
where
    T: gst::glib::prelude::IsA<ges::Clip> + gst::glib::prelude::IsA<ges::TimelineElement> + 'static,
{
    let none = Value::Null;
    let transform = transform.unwrap_or(&none);
    let rotation = number_at(transform, "rotation", 0.0);
    if !rotation.is_finite() {
        return Err("Clip rotation must be a finite number of degrees.".to_string());
    }
    let rotation = rotation.rem_euclid(360.0);
    let mut width = drawn.0 * number_at(transform, "scaleX", 1.0).clamp(0.01, 100.0);
    let mut height = drawn.1 * number_at(transform, "scaleY", 1.0).clamp(0.01, 100.0);

    if rotation > 0.0001 && rotation < 359.9999 {
        // Rotate in source pixels on a transparent canvas big enough for the corners.
        let per_pixel = (width / source.0, height / source.1);
        let largest = per_pixel.0.max(per_pixel.1);
        let (scale_x, scale_y) = (per_pixel.0 / largest, per_pixel.1 / largest);
        let (sin, cos) = rotation.to_radians().sin_cos();
        let (content_w, content_h) = (source.0 * scale_x, source.1 * scale_y);
        let needed_w = content_w * cos.abs() + content_h * sin.abs();
        let needed_h = content_w * sin.abs() + content_h * cos.abs();
        let pad_x = ((needed_w - source.0) / 2.0).ceil().max(0.0);
        let pad_y = ((needed_h - source.1) / 2.0).ceil().max(0.0);
        let effect = ges::Effect::new(&format!(
            "videoconvert ! video/x-raw,format=RGBA ! videobox left=-{pad_x} right=-{pad_x} top=-{pad_y} bottom=-{pad_y} border-alpha=0 ! video/x-raw,format=RGBA ! vdotfilmfx mode=rotate angle={rotation} scale-x={scale_x} scale-y={scale_y} ! videoconvert"
        ))
        .map_err(|error| format!("Could not create the clip rotation effect: {error}"))?;
        clip.add_top_effect(&effect, 0)
            .map_err(|error| format!("Could not apply the clip rotation effect: {error}"))?;
        width = (source.0 + 2.0 * pad_x) * largest;
        height = (source.1 + 2.0 * pad_y) * largest;
    }

    let x = (output.0 - width) / 2.0 + number_at(transform, "x", 0.0) * offset_scale;
    let y = (output.1 - height) / 2.0 + number_at(transform, "y", 0.0) * offset_scale;
    set_child_property(clip, "width", width.round().max(1.0) as i32)?;
    set_child_property(clip, "height", height.round().max(1.0) as i32)?;
    set_child_property(clip, "posx", x.round() as i32)?;
    set_child_property(clip, "posy", y.round() as i32)
}

fn fade_envelope(effects: &[Value], clip_start: f64, clip_end: f64, time: f64) -> Result<f64, String> {
    let mut envelope = 1.0;
    for effect in effects {
        let kind = string_at(effect, "type", "");
        if kind != "fadeIn" && kind != "fadeOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ fade effect yet."));
        }
        let duration = number_at(effect, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ fade needs a duration greater than zero."));
        }
        let clip_time = (time - clip_start).max(0.0);
        let clip_duration = (clip_end - clip_start).max(0.0);
        let multiplier = if kind == "fadeIn" {
            (clip_time / duration).clamp(0.0, 1.0)
        } else {
            ((clip_duration - clip_time) / duration).clamp(0.0, 1.0)
        };
        envelope *= multiplier;
    }
    Ok(envelope)
}

fn apply_fade_automation<T>(
    clip: &T,
    effects: &[Value],
    track_type: ges::TrackType,
    property: &str,
    base_value: f64,
    clip_start: f64,
    clip_end: f64,
    visible_start: f64,
    visible_end: f64,
    source_inpoint: f64,
    source_rate: f64,
) -> Result<(), String>
where
    T: gst::glib::prelude::IsA<ges::Clip> + 'static,
{
    if effects.is_empty() {
        return Ok(());
    }

    let mut timeline_points = vec![visible_start, visible_end];
    for effect in effects {
        let kind = string_at(effect, "type", "");
        if kind != "fadeIn" && kind != "fadeOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ fade effect yet."));
        }
        let duration = number_at(effect, "duration", 0.0);
        if !duration.is_finite() || duration <= 0.0 {
            return Err(format!("The ‘{kind}’ fade needs a duration greater than zero."));
        }
        let edge = if kind == "fadeIn" {
            clip_start + duration
        } else {
            clip_end - duration
        };
        if edge > visible_start && edge < visible_end {
            timeline_points.push(edge);
        }
    }
    timeline_points.sort_by(f64::total_cmp);
    timeline_points.dedup_by(|a, b| (*a - *b).abs() < 0.000_001);

    let source = gst_controller::InterpolationControlSource::new();
    source.set_mode(gst_controller::InterpolationMode::Linear);
    for timeline_time in timeline_points {
        let timestamp = source_inpoint + (timeline_time - visible_start) * source_rate;
        let timestamp = seconds_to_clock_time(timestamp, "fade keyframe")?;
        let value = base_value * fade_envelope(effects, clip_start, clip_end, timeline_time)?;
        if !source.set(timestamp, value) {
            return Err(format!("Could not set a fade keyframe for {property}."));
        }
    }

    let elements = clip.find_track_elements(
        None::<&ges::Track>,
        track_type,
        ges::Source::static_type(),
    );
    if elements.is_empty() {
        return Err(format!("Could not locate the clip's {track_type:?} source for fade automation."));
    }
    for element in elements {
        if !element.set_control_source(&source, property, "direct-absolute") {
            return Err(format!("Could not attach the {property} fade automation to the clip."));
        }
    }
    Ok(())
}

fn color_to_argb(value: &Value, fallback: u32) -> u32 {
    let Some(color) = value.as_str() else {
        return fallback;
    };
    let hex = color.trim_start_matches('#');
    if hex.len() == 6 {
        if let Ok(rgb) = u32::from_str_radix(hex, 16) {
            return 0xff00_0000 | rgb;
        }
    }
    fallback
}

/// Styles a title. The title's source only exists once it is on a committed timeline, and
/// GES silently ignores these values before that.
fn apply_text_style(title: &ges::TitleClip, raw: &Value, output_height: u64) -> Result<(), String> {
    let base_resolution = number_at(raw, "textResolution", 1080.0).max(1.0);
    let scale_factor = output_height as f64 / base_resolution;
    let font_size = (number_at(raw, "fontSize", 72.0) * scale_factor)
        .round()
        .clamp(1.0, 1000.0);
    let family = string_at(raw, "fontFamily", "Arial");
    let weight = if string_at(raw, "fontWeight", "bold") == "bold" { "Bold" } else { "Normal" };
    let style = if string_at(raw, "fontStyle", "normal") == "italic" { "Italic" } else { "Normal" };
    let halignment = match string_at(raw, "textAlign", "center") {
        "left" => ges::TextHAlign::Left,
        "right" => ges::TextHAlign::Right,
        _ => ges::TextHAlign::Center,
    };
    // The text is parsed as Pango markup, so what the user typed has to be escaped.
    let text = gst::glib::markup_escape_text(string_at(raw, "text", ""));
    let markup = match raw.get("backgroundColor").and_then(Value::as_str) {
        Some(color) if !color.is_empty() => {
            let rgb = color_to_argb(&json!(color), 0xff00_0000) & 0x00ff_ffff;
            format!("<span background=\"#{rgb:06x}\" bgalpha=\"80%\">{text}</span>")
        }
        _ => text.to_string(),
    };
    set_child_property(title, "text", markup)?;
    set_child_property(title, "font-desc", format!("{family} {style} {weight} {font_size:.0}px"))?;
    set_child_property(title, "color", color_to_argb(raw.get("textColor").unwrap_or(&Value::Null), 0xffff_ffff))?;
    set_child_property(title, "background", 0u32)?;
    set_child_property(title, "halignment", halignment)?;
    set_child_property(title, "valignment", ges::TextVAlign::Center)
}

fn add_text_clip(
    raw: &Value,
    layer: &ges::Layer,
    export_start: f64,
    export_end: f64,
    output_width: u64,
    output_height: u64,
    text_jobs: &mut Vec<(
        ges::TitleClip,
        Value,
        f64,
        f64,
        f64,
        f64,
        f64,
        u64,
        u64,
        Vec<Value>,
    )>,
) -> Result<bool, String> {
    let text = string_at(raw, "text", "");
    if text.is_empty() {
        return Ok(false);
    }

    let clip_start = number_at(raw, "startTime", 0.0);
    let clip_end = number_at(raw, "endTime", clip_start);
    let visible_start = clip_start.max(export_start);
    let visible_end = clip_end.min(export_end);
    if visible_end <= visible_start {
        return Ok(false);
    }

    let text_effects = raw
        .get("effects")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for effect in &text_effects {
        let kind = string_at(effect, "type", "");
        if kind != "fadeIn" && kind != "fadeOut" {
            return Err(format!("The Rust renderer does not support the ‘{kind}’ text effect yet."));
        }
    }

    let title = ges::TitleClip::new().ok_or("Could not create a text clip")?;
    let start = seconds_to_clock_time(visible_start - export_start, "text start")?;
    let duration = seconds_to_clock_time(visible_end - visible_start, "text duration")?;
    if !title.set_start(start) || !title.set_duration(duration) {
        return Err("Could not apply timing to a text clip.".to_string());
    }

    let opacity = (number_at(raw, "opacity", 100.0) / 100.0).clamp(0.0, 1.0);

    layer
        .add_clip_full(&title)
        .map_err(|error| format!("Could not add text clip to the timeline: {}", error))?;
    eprintln!(
        "[vdot-render] added text clip {} track {} {:.3}s..{:.3}s",
        string_at(raw, "name", "Text"),
        raw.get("trackIndex").and_then(Value::as_i64).unwrap_or(0),
        clip_start,
        clip_end
    );
    text_jobs.push((
        title,
        raw.clone(),
        clip_start,
        clip_end,
        visible_start,
        visible_end,
        opacity,
        output_width,
        output_height,
        text_effects,
    ));
    Ok(true)
}

/// GES gives a clip an element for every audio stream of its file but plays only one of them.
/// Keep and play the one the timeline clip stands for.
fn select_audio_stream(
    timeline: &ges::Timeline,
    clip: &ges::UriClip,
    path: &Path,
    index: u64,
) -> Result<(), String> {
    let elements: Vec<(ges::TimelineElement, Option<String>)> = clip
        .children(false)
        .into_iter()
        .filter(|child| child.is::<ges::AudioUriSource>())
        .map(|child| {
            let stream_id = child
                .downcast_ref::<ges::TrackElement>()
                .and_then(|element| element.asset())
                .and_then(|asset| asset.downcast::<ges::UriSourceAsset>().ok())
                .map(|asset| asset.stream_info())
                .and_then(|info| info.stream_id())
                .map(|id| id.to_string());
            (child, stream_id)
        })
        .collect();
    if elements.is_empty() {
        return Err(unreadable_audio(path));
    }
    if elements.len() < 2 && index == 0 {
        return Ok(());
    }
    let wanted = audio_stream_id(path, index)?
        .filter(|wanted| elements.iter().any(|(_, id)| id.as_ref() == Some(wanted)))
        .ok_or_else(|| format!("{} has no audio stream {}.", path.display(), index + 1))?;
    for (element, _) in elements.iter().filter(|(_, id)| id.as_ref() != Some(&wanted)) {
        clip.remove(element)
            .map_err(|error| format!("Could not select an audio stream of {}: {error}", path.display()))?;
    }
    let element = elements
        .into_iter()
        .find(|(_, id)| id.as_ref() == Some(&wanted))
        .and_then(|(element, _)| element.downcast::<ges::TrackElement>().ok())
        .ok_or("The selected audio stream is not available")?;
    if element.track().is_none() {
        let track = timeline
            .tracks()
            .into_iter()
            .find(|track| track.track_type() == ges::TrackType::AUDIO)
            .ok_or("The timeline has no audio track")?;
        clip.add_child_to_track(&element, &track)
            .map_err(|error| format!("Could not use an audio stream of {}: {error}", path.display()))?;
    }
    Ok(())
}

fn add_media_clips(
    settings: &Value,
    timeline: &ges::Timeline,
    layers: &HashMap<(bool, i64), ges::Layer>,
    export_start: f64,
    export_end: f64,
    output_width: u64,
    output_height: u64,
) -> Result<bool, String> {
    let clips = settings
        .get("clips")
        .and_then(Value::as_array)
        .ok_or("Export request has no clips array")?;
    // Audio clips on different audio tracks overlap, which one GES layer does not allow.
    let mut audio_layers: Vec<(ges::Layer, f64)> = Vec::new();
    let mut has_audio = false;
    let mut added = 0usize;
    let mut pending_fades: Vec<(
        ges::UriClip,
        Vec<Value>,
        ges::TrackType,
        &'static str,
        f64,
        f64,
        f64,
        f64,
        f64,
        f64,
        f64,
    )> = Vec::new();
    let mut pending_effect_automations: Vec<(
        ges::Effect,
        Vec<Value>,
        EffectAutomationKind,
        f64,
        f64,
        f64,
        f64,
        f64,
        f64,
        f64,
    )> = Vec::new();
    let mut deferred: Vec<(
        ges::UriClip,
        Value,
        bool,
        bool,
        bool,
        u64,
        u64,
        f64,
        f64,
        f64,
        f64,
        f64,
        f64,
    )> = Vec::new();
    let mut text_jobs: Vec<(
        ges::TitleClip,
        Value,
        f64,
        f64,
        f64,
        f64,
        f64,
        u64,
        u64,
        Vec<Value>,
    )> = Vec::new();
    for raw in clips {
        if raw.get("isEffectContainer").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let track_index = raw
            .get("trackIndex")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let is_text = raw.get("isTextClip").and_then(Value::as_bool) == Some(true);
        let layer = layers
            .get(&(!is_text, track_index))
            .ok_or_else(|| format!("No timeline layer exists for track {track_index}"))?;
        if is_text {
            if add_text_clip(
                raw,
                layer,
                export_start,
                export_end,
                output_width,
                output_height,
                &mut text_jobs,
            )? {
                added += 1;
            }
            continue;
        }

        let media_value = string_at(raw, "filePath", "");
        if media_value.is_empty() {
            continue;
        }
        let path = input_path(media_value)?;
        if !path.is_file() {
            return Err(format!("Media file was not found: {}", path.display()));
        }

        let clip_start = number_at(raw, "startTime", 0.0);
        let clip_end = number_at(raw, "endTime", clip_start);
        let clip_speed = number_at(raw, "playbackSpeed", 1.0);
        if !clip_speed.is_finite() || !(0.1..=4.0).contains(&clip_speed) {
            return Err("Playback speed must be between 0.1x and 4x.".to_string());
        }
        let visible_start = clip_start.max(export_start);
        let visible_end = clip_end.min(export_end);
        if visible_end <= visible_start {
            continue;
        }

        let trim = number_at(raw, "trimStartTime", 0.0) + (visible_start - clip_start) * clip_speed;
        let render_start = visible_start - export_start;
        let render_duration = visible_end - visible_start;
        let uri = file_uri(&path)?;
        let clip = ges::UriClip::new(&uri)
            .map_err(|error| format!("Could not read media {}: {error}", path.display()))?;

        let is_audio = raw.get("isAudioClip").and_then(Value::as_bool) == Some(true);
        if is_audio {
            // Older projects gave every video an audio clip, even videos without sound.
            let audio_stream = integer_at(raw, "audioStream", 0);
            if audio_stream == 0 && audio_stream_id(&path, 0)?.is_none() {
                continue;
            }
            clip.set_supported_formats(ges::TrackType::AUDIO);
            has_audio = true;
        } else {
            // The timeline's audio clips are the only source of sound, as in the preview.
            clip.set_supported_formats(ges::TrackType::VIDEO);
        }

        if let Some(source_max) = clip.max_duration() {
            let source_seconds = source_max.nseconds() as f64 / 1_000_000_000.0;
            if source_seconds <= 0.000_1 {
                let diagnostics = probe_media(path.clone()).unwrap_or_else(|error| {
                    json!({ "diagnosticError": error })
                });
                let probe_error = diagnostics
                    .get("diagnosticError")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let codec_note = format!(
                    "video={:?} audio={:?} missing={:?} status={:?} error={}",
                    diagnostics.get("videoCodec").and_then(Value::as_str).unwrap_or("?"),
                    diagnostics.get("audioCodecs").and_then(Value::as_array).map(|list| list.len()).unwrap_or(0),
                    diagnostics.get("missingPlugins").and_then(Value::as_array).map(|list| list.len()).unwrap_or(0),
                    diagnostics.get("decoderStatus").and_then(Value::as_str).unwrap_or("?"),
                    probe_error
                );
                return Err(format!(
                    "The media file {} could not be read for rendering (probe: {}). Its codecs may be unsupported in this build; check the import warning for this file.",
                    path.display(),
                    codec_note
                ));
            }
            if trim > source_seconds + 0.000_1 {
                return Err(format!(
                    "Clip trim {trim:.3}s starts beyond the media duration {source_seconds:.3}s for {}",
                    path.display()
                ));
            }
        }
        let inpoint = seconds_to_clock_time(trim, "clip trim")?;
        let start = seconds_to_clock_time(render_start, "clip start")?;
        let duration = seconds_to_clock_time(render_duration, "clip duration")?;
        if !clip.set_inpoint(inpoint) {
            return Err(format!("Could not apply clip trim to {}", path.display()));
        }
        if !clip.set_start(start) || !clip.set_duration(duration) {
            return Err(format!("Could not apply clip timing to {}", path.display()));
        }

        let layer = if is_audio {
            let free = audio_layers
                .iter()
                .position(|(_, busy_until)| *busy_until <= render_start + 0.000_001);
            let slot = free.unwrap_or_else(|| {
                audio_layers.push((timeline.append_layer(), 0.0));
                audio_layers.len() - 1
            });
            audio_layers[slot].1 = render_start + render_duration;
            &audio_layers[slot].0
        } else {
            layer
        };
        layer
            .add_clip_full(&clip)
            .map_err(|error| format!("Could not add {} to the timeline: {}", path.display(), error))?;
        if is_audio {
            select_audio_stream(timeline, &clip, &path, integer_at(raw, "audioStream", 0))?;
        }
        eprintln!(
            "[vdot-render] added clip {} track {} {:.3}s..{:.3}s (visible {:.3}s..{:.3}s) audio={} linked={}",
            raw.get("name").and_then(Value::as_str).unwrap_or("clip"),
            track_index,
            clip_start,
            clip_end,
            visible_start,
            visible_end,
            raw.get("isAudioClip").and_then(Value::as_bool).unwrap_or(false),
            raw.get("linkedClipId").and_then(Value::as_str).unwrap_or("-")
        );

        // Child properties and track-element effects only exist once the clip's
        // track elements are committed, so defer configuration until after the
        // timeline commit below.
        deferred.push((
            clip.clone(),
            raw.clone(),
            is_audio,
            is_audio,
            raw.get("maintainAudioPitch").and_then(Value::as_bool).unwrap_or(true),
            output_width,
            output_height,
            clip_start,
            clip_end,
            visible_start,
            visible_end,
            trim,
            clip_speed,
        ));
        let audio_effects = raw
            .get("audioEffects")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        if !audio_effects.is_empty() {
            pending_fades.push((
                clip.clone(),
                audio_effects,
                ges::TrackType::AUDIO,
                "volume",
                number_at(raw, "volume", 1.0).clamp(0.0, 10.0),
                clip_start,
                clip_end,
                visible_start,
                visible_end,
                trim,
                clip_speed,
            ));
        }
        if !is_audio {
            let video_fades = raw
                .get("effects")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|effect| matches!(string_at(effect, "type", ""), "fadeIn" | "fadeOut"))
                .cloned()
                .collect::<Vec<_>>();
            if !video_fades.is_empty() {
                pending_fades.push((
                    clip.clone(),
                    video_fades,
                    ges::TrackType::VIDEO,
                    "alpha",
                    (number_at(raw, "opacity", 100.0) / 100.0).clamp(0.0, 1.0),
                    clip_start,
                    clip_end,
                    visible_start,
                    visible_end,
                    trim,
                    clip_speed,
                ));
            }
        }
        added += 1;
    }

    if added == 0 {
        return Err("There are no media clips in the selected export range.".to_string());
    }
    timeline.commit_sync();
    for (
        title,
        raw,
        clip_start,
        clip_end,
        visible_start,
        visible_end,
        opacity,
        job_width,
        job_height,
        text_effects,
    ) in text_jobs.drain(..) {
        apply_text_style(&title, &raw, job_height)?;
        set_child_property(&title, "alpha", opacity)?;
        set_child_property(
            &title,
            "draw-shadow",
            raw.get("textShadow").and_then(Value::as_bool).unwrap_or(true),
        )?;
        let base_resolution = number_at(&raw, "textResolution", 1080.0).max(1.0);
        let scale_factor = job_height as f64 / base_resolution;
        if let Some(transform) = raw.get("transform").filter(|value| !value.is_null()) {
            let frame = (job_width as f64, job_height as f64);
            apply_clip_layout(&title, frame, frame, frame, Some(transform), scale_factor)?;
        }
        apply_fade_automation(
            &title,
            &text_effects,
            ges::TrackType::VIDEO,
            "alpha",
            opacity,
            clip_start,
            clip_end,
            visible_start,
            visible_end,
            0.0,
            1.0,
        )?;
    }
    for (
        clip,
        raw,
        is_audio,
        apply_audio,
        maintain_pitch,
        output_width,
        output_height,
        clip_start,
        clip_end,
        visible_start,
        visible_end,
        trim,
        clip_speed,
    ) in deferred.drain(..) {
        apply_playback_speed(&clip, clip_speed, is_audio, apply_audio, maintain_pitch)?;
        // Until its speed is known, GES cuts a slowed-down clip to the length of its file.
        if clip_speed < 1.0
            && !clip.set_duration(seconds_to_clock_time(visible_end - visible_start, "clip duration")?)
        {
            return Err("Could not apply the length of a slowed-down clip.".to_string());
        }
        let mut pending_effects = Vec::new();
        let mut blur_scale = 1.0;
        if is_audio {
            let volume = number_at(&raw, "volume", 1.0).clamp(0.0, 10.0);
            set_child_property(&clip, "volume", volume)?;
        } else {
            let opacity = (number_at(&raw, "opacity", 100.0) / 100.0).clamp(0.0, 1.0);
            if opacity < 1.0 {
                set_child_property(&clip, "alpha", opacity)?;
            }
            let output = (output_width as f64, output_height as f64);
            // Offsets and blur radii are stored in project pixels.
            let project_scale =
                output.1 / number_at(settings, "projectHeight", output.1).max(1.0);
            let source = source_video_size(&clip).unwrap_or(output);
            let fit = (output.0 / source.0).min(output.1 / source.1);
            let drawn = (source.0 * fit, source.1 * fit);
            blur_scale = project_scale / fit;
            pending_effects = apply_static_effects(&clip, &raw, blur_scale)?;
            let transform = raw.get("transform").filter(|value| !value.is_null());
            apply_clip_layout(&clip, source, drawn, output, transform, project_scale)?;
            // Clips whose audio was not split off still carry their own volume.
            if apply_audio {
                let volume = number_at(&raw, "volume", 1.0).clamp(0.0, 10.0);
                let _ = set_child_property(&clip, "volume", volume);
            }
            let method = string_at(&raw, "timeInterpolation", "frame-sampling");
            apply_time_interpolation(&clip, clip_speed, method, output_frame_rate(settings))?;
        }
        for (effect, transitions, kind) in pending_effects {
            pending_effect_automations.push((
                effect,
                transitions,
                kind,
                clip_start,
                clip_end,
                visible_start,
                visible_end,
                trim,
                clip_speed,
                blur_scale,
            ));
        }
    }
    for (clip, effects, track_type, property, base_value, clip_start, clip_end, visible_start, visible_end, source_inpoint, source_rate) in pending_fades {
        apply_fade_automation(
            &clip,
            &effects,
            track_type,
            property,
            base_value,
            clip_start,
            clip_end,
            visible_start,
            visible_end,
            source_inpoint,
            source_rate,
        )?;
    }
    for (effect, transitions, kind, clip_start, clip_end, visible_start, visible_end, source_inpoint, source_rate, blur_scale) in pending_effect_automations {
        match kind {
            EffectAutomationKind::Blur => apply_blur_automation(
                &effect,
                &transitions,
                clip_start,
                clip_end,
                visible_start,
                visible_end,
                source_inpoint,
                source_rate,
                blur_scale,
            )?,
            EffectAutomationKind::WhiteFade => apply_white_fade_automation(
                &effect,
                &transitions,
                clip_start,
                clip_end,
                visible_start,
                visible_end,
                source_inpoint,
                source_rate,
            )?,
        }
    }
    Ok(has_audio)
}

fn fill_export_tail(
    timeline: &ges::Timeline,
    layer: &ges::Layer,
    export_start: f64,
    export_end: f64,
) -> Result<(), String> {
    if export_end <= export_start {
        return Ok(());
    }
    // Clips are placed relative to the export start, so the tail is measured from zero too.
    let tail_start = timeline.duration().nseconds() as f64 / 1_000_000_000.0;
    let tail_end = export_end - export_start;
    if tail_end <= tail_start + 0.000_001 {
        return Ok(());
    }
    let clip = ges::TestClip::new().ok_or("Could not create the export tail gap filler.")?;
    clip.set_vpattern(ges::VideoTestPattern::Black);
    clip.set_mute(true);
    clip.set_start(seconds_to_clock_time(tail_start, "export tail gap start")?);
    clip.set_duration(seconds_to_clock_time(tail_end - tail_start, "export tail gap duration")?);
    layer
        .add_clip_full(&clip)
        .map_err(|error| format!("Could not add the export tail gap filler: {error}"))?;
    eprintln!(
        "[vdot-render] export tail gap {:.3}s..{:.3}s (black, silent)",
        tail_start, tail_end
    );
    timeline.commit_sync();
    Ok(())
}

fn output_dimensions(settings: &Value) -> Result<(u64, u64), String> {
    let video = settings.get("video").unwrap_or(&Value::Null);
    let width = video
        .get("width")
        .map(|value| value.as_u64().ok_or("Output width must be a positive whole number."))
        .transpose()?
        .unwrap_or(1920);
    let height = video
        .get("height")
        .map(|value| value.as_u64().ok_or("Output height must be a positive whole number."))
        .transpose()?
        .unwrap_or(1080);
    if !(16..=7680).contains(&width) || !(16..=4320).contains(&height) {
        return Err("Output resolution must be between 16×16 and 7680×4320 pixels.".to_string());
    }
    // AV1 4:2:0 video needs even dimensions.
    Ok((width & !1, height & !1))
}

fn output_frame_rate(settings: &Value) -> i32 {
    let video = settings.get("video").unwrap_or(&Value::Null);
    integer_at(video, "frameRate", 30).clamp(1, 120) as i32
}

/// SVT-AV1 settings derived from the export dialog. Quality (CRF) drives the encode
/// and the chosen bitrate caps it.
struct VideoEncoderSettings {
    crf: i32,
    max_bitrate_kbps: u32,
    preset: u32,
}

impl VideoEncoderSettings {
    fn from_request(settings: &Value) -> Self {
        let video = settings.get("video").unwrap_or(&Value::Null);
        let name = string_at(video, "preset", "").to_ascii_lowercase();
        let preset = match name.split_whitespace().next().unwrap_or("") {
            "ultrafast" => 12,
            "superfast" => 11,
            "veryfast" => 10,
            "faster" => 9,
            "fast" => 8,
            "slow" => 6,
            "slower" => 5,
            "veryslow" => 4,
            _ => 7,
        };
        Self {
            crf: integer_at(video, "quality", 28).clamp(1, 63) as i32,
            max_bitrate_kbps: integer_at(video, "bitrate", 8000).clamp(250, 100_000) as u32,
            preset,
        }
    }

    /// Near-lossless and quick: used for the temporary file that the adjustment-layer
    /// pass decodes, so encoding twice does not visibly cost quality.
    fn intermediate() -> Self {
        Self { crf: 8, max_bitrate_kbps: 0, preset: 11 }
    }
}

fn create_profile(
    settings: &Value,
    has_audio: bool,
    output_width: u64,
    output_height: u64,
    encoder: &VideoEncoderSettings,
) -> Result<pbutils::EncodingContainerProfile, String> {
    let container_name = string_at(settings, "container", "MP4");
    let container_caps = if container_name.to_ascii_uppercase().contains("MKV") {
        gst::Caps::builder("video/x-matroska").build()
    } else if container_name.to_ascii_uppercase().contains("MP4") {
        gst::Caps::builder("video/quicktime")
            .field("variant", "iso")
            .build()
    } else {
        return Err("The Rust renderer currently exports MP4 or MKV only.".to_string());
    };

    let width = output_width as i32;
    let height = output_height as i32;
    let frame_rate = output_frame_rate(settings);

    let audio = settings.get("audio").unwrap_or(&Value::Null);
    let audio_bitrate = integer_at(audio, "bitrate", 160).clamp(32, 510) as i32 * 1000;
    let sample_rate = string_at(audio, "sampleRate", "48000");
    let sample_rate = sample_rate
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect::<String>()
        .parse::<i32>()
        .unwrap_or(48_000)
        .clamp(8_000, 192_000);

    let video_format = gst::Caps::builder("video/x-av1")
        .field("stream-format", "obu-stream")
        .field("alignment", "tu")
        .build();
    let video_restriction = gst::Caps::builder("video/x-raw")
        .field("width", width)
        .field("height", height)
        .field("framerate", gst::Fraction::new(frame_rate, 1))
        .build();
    let keyframe_interval = settings
        .pointer("/video/keyframeInterval")
        .and_then(Value::as_i64)
        .map_or(-2, |frames| frames.clamp(1, 1000) as i32);
    let video_elements = ElementProperties::builder_map()
        .item(
            ElementPropertiesMapItem::builder("svtav1enc")
                .field("crf", encoder.crf)
                .field("max-bitrate", encoder.max_bitrate_kbps)
                .field("preset", encoder.preset)
                .field("parameters-string", limits::encoder_parameters(output_width, output_height))
                // Frames between keyframes; -2 lets the encoder decide.
                .field("intra-period-length", keyframe_interval)
                .build(),
        )
        .build();
    let video_profile = pbutils::EncodingVideoProfile::builder(&video_format)
        .name("AV1")
        .description("Royalty-free AV1 video")
        .restriction(&video_restriction)
        .presence(1)
        .element_properties(video_elements)
        .build();

    let audio_format = gst::Caps::builder("audio/x-opus").build();
    let audio_elements = ElementProperties::builder_map()
        .item(
            ElementPropertiesMapItem::builder("opusenc")
                .field("bitrate", audio_bitrate)
                .build(),
        )
        .build();
    let audio_profile = pbutils::EncodingAudioProfile::builder(&audio_format)
        .name("Opus")
        .description("Royalty-free Opus audio")
        .restriction(
            &gst::Caps::builder("audio/x-raw")
                .field("rate", sample_rate)
                .field("channels", 2i32)
                .build(),
        )
        .presence(if has_audio { 1 } else { 0 })
        .element_properties(audio_elements)
        .build();

    let mut profile = pbutils::EncodingContainerProfile::builder(&container_caps)
        .name(if container_name.to_ascii_uppercase().contains("MKV") {
            "vDot AV1 + Opus Matroska"
        } else {
            "vDot AV1 + Opus MP4"
        })
        .description("vDot royalty-free AV1 video with Opus audio")
        .add_profile(video_profile);
    if has_audio {
        profile = profile.add_profile(audio_profile);
    }
    Ok(profile.build())
}

fn render(settings: Value) -> Result<String, String> {
    ges::init().map_err(|error| format!("GStreamer could not initialize: {error}"))?;
    register_film_fx()?;
    if gst::ElementFactory::find("svtav1enc").is_none() {
        return Err("The AV1 encoder is missing from this vDot installation. Reinstall vDot and try again.".to_string());
    }
    // Older installs leave gstrav1e.dll behind; never let it be picked, it is far too slow.
    if let Some(rav1e) = gst::ElementFactory::find("rav1enc") {
        rav1e.set_rank(gst::Rank::NONE);
    }

    let output_path = PathBuf::from(string_at(&settings, "outputPath", ""));
    if output_path.as_os_str().is_empty() {
        return Err("Choose an output path before rendering.".to_string());
    }
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("Could not create output folder: {error}"))?;
    }
    let output_uri = file_uri(&output_path)?;

    let export_start = number_at(&settings, "startTime", 0.0).max(0.0);
    let export_end = number_at(&settings, "endTime", number_at(&settings, "duration", 0.0));
    if !export_end.is_finite() || export_end <= export_start {
        return Err("The selected export range is empty.".to_string());
    }
    eprintln!("[vdot-render] export range {export_start:.3}s..{export_end:.3}s output {}", output_path.display());

    let raw_clips = settings
        .get("clips")
        .and_then(Value::as_array)
        .ok_or("Export request has no clips array")?;
    // Match the preview: text is always above video, and lower track numbers are above higher
    // ones. GES puts the first layer on top, and (false, _) sorts before (true, _).
    let mut layer_keys: Vec<(bool, i64)> = raw_clips
        .iter()
        .filter(|clip| clip.get("isEffectContainer").and_then(Value::as_bool) != Some(true))
        .map(|clip| {
            (
                clip.get("isTextClip").and_then(Value::as_bool) != Some(true),
                clip.get("trackIndex").and_then(Value::as_i64).unwrap_or(0),
            )
        })
        .collect();
    layer_keys.sort_unstable();
    layer_keys.dedup();
    let (output_width, output_height) = output_dimensions(&settings)?;
    let frame_rate = output_frame_rate(&settings);
    let timeline = ges::Timeline::new_audio_video();
    // Compose at the export size; GES otherwise composes at 1280x720 and rescales the result.
    for track in timeline.tracks() {
        if track.track_type() == ges::TrackType::VIDEO {
            track.set_restriction_caps(
                &gst::Caps::builder("video/x-raw")
                    .field("width", output_width as i32)
                    .field("height", output_height as i32)
                    .field("framerate", gst::Fraction::new(frame_rate, 1))
                    .build(),
            );
        }
    }
    let mut layers = HashMap::new();
    for key in layer_keys {
        layers.insert(key, timeline.append_layer());
    }
    let filler_layer = timeline.append_layer();
    eprintln!("[vdot-render] output {output_width}x{output_height} container {}", string_at(&settings, "container", "MP4"));
    let has_audio = add_media_clips(
        &settings,
        &timeline,
        &layers,
        export_start,
        export_end,
        output_width,
        output_height,
    )?;
    fill_export_tail(&timeline, &filler_layer, export_start, export_end)?;
    let containers = adjustment_containers(&settings, export_start, export_end);
    let encoder = if containers.is_empty() {
        VideoEncoderSettings::from_request(&settings)
    } else {
        VideoEncoderSettings::intermediate()
    };
    // With adjustment layers the first pass is only half of the work.
    let first_pass_share = if containers.is_empty() { 100.0 } else { 50.0 };
    let profile = create_profile(&settings, has_audio, output_width, output_height, &encoder)?;
    let pipeline = ges::Pipeline::new();
    pipeline
        .set_timeline(&timeline)
        .map_err(|error| format!("Could not attach the timeline: {error}"))?;
    // GES prerolls its preview sinks even in render mode; point them at fakesinks so the
    // missing autovideosink/autoaudiosink factories cannot produce NULL-object criticals.
    if let Ok(fake_video) = gst::ElementFactory::make("fakesink").build() {
        pipeline.preview_set_video_sink(Some(&fake_video));
    }
    if let Ok(fake_audio) = gst::ElementFactory::make("fakesink").build() {
        pipeline.preview_set_audio_sink(Some(&fake_audio));
    }
    pipeline
        .set_render_settings(&output_uri, &profile)
        .map_err(|error| format!("Could not configure the AV1/Opus export: {error}"))?;
    pipeline
        .set_mode(ges::PipelineFlags::RENDER)
        .map_err(|error| format!("Could not prepare the render pipeline: {error}"))?;
    eprintln!("[vdot-render] render pipeline ready, starting encode");

    let bus = pipeline
        .bus()
        .ok_or("The render pipeline did not create a message bus")?;
    pipeline
        .set_state(gst::State::Playing)
        .map_err(|error| format!("The render pipeline could not start: {error}"))?;

    let total_duration = seconds_to_clock_time(export_end - export_start, "export duration")?;
    let mut last_progress = -1i32;
    let mut stall_logged_at: Option<Instant> = None;
    loop {
        if let Some(message) = bus.timed_pop(gst::ClockTime::from_mseconds(200)) {
            use gst::MessageView;
            match message.view() {
                MessageView::Eos(..) => break,
                MessageView::Error(error) => {
                    let detail = error
                        .debug()
                        .map(|debug| format!("{} ({debug})", error.error()))
                        .unwrap_or_else(|| error.error().to_string());
                    let _ = pipeline.set_state(gst::State::Null);
                    return Err(format!("Render failed: {detail}"));
                }
                MessageView::Warning(warning) => {
                    let detail = warning
                        .debug()
                        .map(|debug| format!("{} ({debug})", warning.error()))
                        .unwrap_or_else(|| warning.error().to_string());
                    eprintln!("[vdot-render] bus warning: {detail}");
                }
                _ => {}
            }
        }

        if let Some(position) = pipeline.query_position::<gst::ClockTime>() {
            let progress = ((position.nseconds() as f64 / total_duration.nseconds() as f64) * first_pass_share)
                .floor()
                .clamp(0.0, 99.0) as i32;
            if progress != last_progress {
                last_progress = progress;
                stall_logged_at = None;
                emit(json!({ "type": "progress", "progress": progress }));
            } else if stall_logged_at.is_none() {
                stall_logged_at = Some(Instant::now());
            } else if stall_logged_at.map(|at| at.elapsed().as_secs() > 30).unwrap_or(false) {
                eprintln!(
                    "[vdot-render] no progress for 30s at {:.3}s of {:.3}s (progress {progress}%)",
                    position.nseconds() as f64 / 1_000_000_000.0,
                    total_duration.nseconds() as f64 / 1_000_000_000.0
                );
                stall_logged_at = Some(Instant::now());
            }
        }
    }
    let _ = pipeline.set_state(gst::State::Null);

    if !output_path.is_file() {
        return Err("The encoder finished without creating an output file.".to_string());
    }
    if let Ok(metadata) = fs::metadata(&output_path) {
        eprintln!("[vdot-render] first pass complete, output {} bytes", metadata.len());
    }
    if !containers.is_empty() {
        eprintln!("[vdot-render] starting adjustment-layer pass for {} container(s)", containers.len());
        let nonce = std::process::id();
        let adjusted_sibling = {
            let mut name = std::ffi::OsString::from(".");
            name.push(output_path.file_name().unwrap_or_default());
            name.push(format!(".vdot-adjust-{nonce}."));
            name.push(output_path.extension().unwrap_or_default());
            output_path.with_file_name(name)
        };
        apply_adjustment_pass(
            &settings,
            &output_path,
            &adjusted_sibling,
            export_start,
            export_end,
            has_audio,
        )?;
        let _ = fs::remove_file(&output_path);
        fs::rename(&adjusted_sibling, &output_path)
            .map_err(|error| format!("Could not finalize the adjustment-layer pass: {error}"))?;
    }
    if let Ok(metadata) = fs::metadata(&output_path) {
        eprintln!("[vdot-render] export complete, final output {} bytes", metadata.len());
    }
    Ok(output_path.to_string_lossy().to_string())
}

fn adjustment_containers(settings: &Value, export_start: f64, export_end: f64) -> Vec<Value> {
    let mut containers: Vec<Value> = Vec::new();
    if let Some(clips) = settings.get("clips").and_then(Value::as_array) {
        for clip in clips {
            if clip.get("isEffectContainer").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let effects = clip.get("effects").and_then(Value::as_array);
            if effects.map(|list| list.is_empty()).unwrap_or(true) {
                continue;
            }
            let start = number_at(clip, "startTime", 0.0);
            let end = number_at(clip, "endTime", start);
            if end.min(export_end) <= start.max(export_start) {
                continue;
            }
            containers.push(clip.clone());
        }
    }
    containers.sort_by(|a, b| {
        number_at(a, "startTime", 0.0)
            .partial_cmp(&number_at(b, "startTime", 0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    containers
}

fn adjustment_pipeline_description(
    settings: &Value,
    first_path: &str,
    final_path: &str,
    has_audio: bool,
) -> Result<String, String> {
    let VideoEncoderSettings { crf, max_bitrate_kbps, preset } =
        VideoEncoderSettings::from_request(settings);
    let (width, height) = output_dimensions(settings)?;
    let limits = limits::encoder_parameters(width, height);
    let audio = settings.get("audio").unwrap_or(&Value::Null);
    let audio_bitrate = integer_at(audio, "bitrate", 160).clamp(32, 510) as i32 * 1000;
    let sample_rate = string_at(audio, "sampleRate", "48000");
    let sample_rate = sample_rate
        .chars()
        .take_while(|character| character.is_ascii_digit())
        .collect::<String>()
        .parse::<i32>()
        .unwrap_or(48_000)
        .clamp(8_000, 192_000);
    let container_name = string_at(settings, "container", "MP4");
    let mux = if container_name.to_ascii_uppercase().contains("MKV") {
        "matroskamux"
    } else {
        "qtmux"
    };
    let audio_branch = if has_audio {
        format!(" db.src_1 ! queue ! audioconvert ! audioresample ! capsfilter caps=audio/x-raw,rate={sample_rate},channels=2 ! opusenc name=aenc bitrate={audio_bitrate} ! mux.audio_0")
    } else {
        String::new()
    };
    Ok(format!(
        "{mux} name=mux filesrc location=\"{first_path}\" ! decodebin name=db db.src_0 ! queue ! videoconvert ! video/x-raw,format=RGBA ! ADJUSTMENT_CHAIN ! videoconvert ! svtav1enc name=venc crf={crf} max-bitrate={max_bitrate_kbps} preset={preset} parameters-string=\"{limits}\" ! av1parse ! capsfilter caps=video/x-av1,stream-format=obu-stream,alignment=tu ! mux.video_0{audio_branch} mux.src ! filesink location=\"{final_path}\""
    ))
}

/// Restricts keyframes to the layer's own time range (neutral outside it) and converts them
/// from project time to export time.
fn window_keyframes(
    points: &[(f64, f64)],
    neutral: f64,
    clip_start: f64,
    clip_end: f64,
    export_start: f64,
) -> Vec<(f64, f64)> {
    const EDGE: f64 = 0.000_01;
    let inside = |time: f64| -> f64 {
        let (first, last) = (points[0], points[points.len() - 1]);
        if time <= first.0 {
            return first.1;
        }
        for pair in points.windows(2) {
            if time <= pair[1].0 {
                let progress = (time - pair[0].0) / (pair[1].0 - pair[0].0).max(EDGE);
                return pair[0].1 + (pair[1].1 - pair[0].1) * progress;
            }
        }
        last.1
    };
    let start = clip_start.max(export_start);
    let mut result = Vec::new();
    if start - export_start > 2.0 * EDGE {
        result.push((0.0, neutral));
        result.push((start - export_start - EDGE, neutral));
    }
    result.push((start - export_start, inside(start)));
    for (time, value) in points {
        if *time > start + EDGE && *time < clip_end - 2.0 * EDGE {
            result.push((time - export_start, *value));
        }
    }
    result.push((clip_end - export_start - EDGE, inside(clip_end)));
    result.push((clip_end - export_start, neutral));
    result
}

fn build_adjustment_chain(
    containers: &[Value],
    export_start: f64,
    blur_scale: f64,
) -> Result<(String, Vec<(String, String, Vec<(f64, f64)>)>), String> {
    let mut parts: Vec<String> = Vec::new();
    let mut bindings: Vec<(String, String, Vec<(f64, f64)>)> = Vec::new();
    let mut index = 0usize;
    for container in containers {
        let clip_start = number_at(container, "startTime", 0.0);
        let clip_end = number_at(container, "endTime", clip_start);
        let first_binding = bindings.len();
        let effects = container
            .get("effects")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for effect in &effects {
            let kind = string_at(effect, "type", "");
            let name = format!("adj{index}");
            index += 1;
            match kind {
                "colorAdjust" => {
                    let brightness = number_at(effect, "brightness", 0.0) / 100.0;
                    let contrast = 1.0 + number_at(effect, "contrast", 0.0) / 100.0;
                    let saturation = 1.0 + number_at(effect, "saturation", 0.0) / 100.0;
                    let hue = number_at(effect, "hue", 0.0) / 180.0;
                    parts.push(format!("videobalance name={name}"));
                    for property in ["brightness", "contrast", "saturation", "hue"] {
                        let value = match property {
                            "brightness" => brightness,
                            "contrast" => contrast,
                            "saturation" => saturation,
                            _ => hue,
                        };
                        bindings.push((
                            name.clone(),
                            property.to_string(),
                            vec![(clip_start, value), (clip_end, value)],
                        ));
                    }
                }
                "hueShift" => {
                    let hue = number_at(effect, "hue", 0.0) / 180.0;
                    parts.push(format!("videobalance name={name}"));
                    bindings.push((
                        name.clone(),
                        "hue".to_string(),
                        vec![(clip_start, hue), (clip_end, hue)],
                    ));
                }
                "vibrance" => {
                    let saturation =
                        (1.0 + number_at(effect, "saturation", 0.0).clamp(-100.0, 100.0) / 100.0)
                            .clamp(0.0, 2.0);
                    parts.push(format!("videobalance name={name}"));
                    bindings.push((
                        name.clone(),
                        "saturation".to_string(),
                        vec![(clip_start, saturation), (clip_end, saturation)],
                    ));
                }
                "sharpen" => {
                    let amount = number_at(effect, "sharpenAmount", 0.0).clamp(0.0, 100.0);
                    let contrast = 1.0 + amount / 200.0;
                    parts.push(format!("videobalance name={name}"));
                    bindings.push((
                        name.clone(),
                        "contrast".to_string(),
                        vec![(clip_start, contrast), (clip_end, contrast)],
                    ));
                }
                "distort" => {
                    let amount = number_at(effect, "distortAmount", 0.0).clamp(0.0, 100.0);
                    if amount <= 0.0 {
                        index -= 1;
                        continue;
                    }
                    let degrees = (amount * 3.6).rem_euclid(360.0);
                    let signed = if degrees > 180.0 { degrees - 360.0 } else { degrees };
                    let hue = signed / 180.0;
                    let hue_name = name.clone();
                    parts.push(format!("videobalance name={hue_name}"));
                    bindings.push((
                        hue_name.clone(),
                        "hue".to_string(),
                        vec![(clip_start, hue), (clip_end, hue)],
                    ));
                    let sigma = amount / 20.0;
                    let blur_name = format!("{name}b");
                    parts.push(format!(
                        "vdotfilmfx name={blur_name} mode=blur sigma=0"
                    ));
                    bindings.push((
                        blur_name.clone(),
                        "sigma".to_string(),
                        vec![(clip_start, sigma), (clip_end, sigma)],
                    ));
                }
                "extract" => {
                    let amount = number_at(effect, "extractAmount", 100.0).clamp(0.0, 100.0) / 100.0;
                    let saturation = (1.0 - amount).clamp(0.0, 2.0);
                    parts.push(format!("videobalance name={name}"));
                    bindings.push((
                        name.clone(),
                        "saturation".to_string(),
                        vec![(clip_start, saturation), (clip_end, saturation)],
                    ));
                }
                "invert" | "vignette" => {
                    let property = if kind == "invert" {
                        "invertAmount"
                    } else {
                        "vignetteAmount"
                    };
                    let amount =
                        number_at(effect, property, 0.0).clamp(0.0, 100.0) / 100.0;
                    if amount <= 0.0 {
                        index -= 1;
                        continue;
                    }
                    parts.push(format!("vdotfilmfx name={name} mode={kind} amount=0"));
                    bindings.push((
                        name.clone(),
                        "amount".to_string(),
                        vec![(clip_start, amount), (clip_end, amount)],
                    ));
                }
                "fadeIn" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘fadeIn’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    parts.push(format!("vdotfilmfx name={name} mode=blackfade amount=0"));
                    bindings.push((
                        name.clone(),
                        "amount".to_string(),
                        vec![(clip_start, 1.0), (clip_start + duration, 0.0)],
                    ));
                }
                "fadeOut" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘fadeOut’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    let fade_start = clip_end - duration;
                    parts.push(format!("vdotfilmfx name={name} mode=blackfade amount=0"));
                    bindings.push((
                        name.clone(),
                        "amount".to_string(),
                        vec![(fade_start, 0.0), (clip_end, 1.0)],
                    ));
                }
                "whiteFadeIn" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘whiteFadeIn’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    parts.push(format!("vdotfilmfx name={name} mode=whitefade amount=0"));
                    bindings.push((
                        name.clone(),
                        "amount".to_string(),
                        vec![(clip_start, 1.0), (clip_start + duration, 0.0)],
                    ));
                }
                "whiteFadeOut" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘whiteFadeOut’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    let fade_start = clip_end - duration;
                    parts.push(format!("vdotfilmfx name={name} mode=whitefade amount=0"));
                    bindings.push((
                        name.clone(),
                        "amount".to_string(),
                        vec![(fade_start, 0.0), (clip_end, 1.0)],
                    ));
                }
                "blurIn" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘blurIn’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    parts.push(format!(
                        "vdotfilmfx name={name} mode=blur sigma=0"
                    ));
                    bindings.push((
                        name.clone(),
                        "sigma".to_string(),
                        vec![(clip_start, 20.0), (clip_start + duration, 0.0)],
                    ));
                }
                "blurOut" => {
                    let duration = number_at(effect, "duration", 0.0);
                    if duration <= 0.0 {
                        return Err("The ‘blurOut’ adjustment effect needs a duration greater than zero.".to_string());
                    }
                    let fade_start = clip_end - duration;
                    parts.push(format!(
                        "vdotfilmfx name={name} mode=blur sigma=0"
                    ));
                    bindings.push((
                        name.clone(),
                        "sigma".to_string(),
                        vec![(fade_start, 0.0), (clip_end, 20.0)],
                    ));
                }
                unsupported => {
                    return Err(format!(
                        "The Rust renderer does not support the ‘{unsupported}’ adjustment-layer effect yet."
                    ));
                }
            }
        }
        for (_, property, points) in &mut bindings[first_binding..] {
            let neutral = match property.as_str() {
                "contrast" | "saturation" => 1.0,
                _ => 0.0,
            };
            if property == "sigma" {
                points.iter_mut().for_each(|point| point.1 *= blur_scale);
            }
            *points = window_keyframes(points, neutral, clip_start, clip_end, export_start);
        }
    }
    if parts.is_empty() {
        parts.push("identity".to_string());
    }
    Ok((parts.join(" ! "), bindings))
}

fn apply_adjustment_pass(
    settings: &Value,
    first_output: &Path,
    final_output: &Path,
    export_start: f64,
    export_end: f64,
    has_audio: bool,
) -> Result<(), String> {
    let containers = adjustment_containers(settings, export_start, export_end);
    if containers.is_empty() {
        return Ok(());
    }
    let (chain, bindings) = {
        let (_, height) = output_dimensions(settings)?;
        let project_height = number_at(settings, "projectHeight", height as f64).max(1.0);
        build_adjustment_chain(&containers, export_start, height as f64 / project_height)?
    };
    let first_lossy = first_output.to_string_lossy().replace('\\', "/");
    let final_lossy = final_output.to_string_lossy().replace('\\', "/");
    let mut description = adjustment_pipeline_description(
        settings,
        &first_lossy,
        &final_lossy,
        has_audio,
    )?;
    description = description.replace("ADJUSTMENT_CHAIN", &chain);
    let pipeline = gst::parse::launch(&description)
        .map_err(|error| format!("Could not build the adjustment-layer pass: {error}"))?;
    let bin = pipeline.downcast_ref::<gst::Bin>().ok_or("Adjustment pass pipeline is not a bin")?;
    use gst::prelude::*;
    for (element_name, property, points) in &bindings {
        let element = bin
            .by_name(element_name)
            .ok_or_else(|| format!("Adjustment pass is missing element {element_name}"))?;
        let source = gst_controller::InterpolationControlSource::new();
        source.set_mode(gst_controller::InterpolationMode::Linear);
        for (seconds, value) in points {
            let timestamp = seconds_to_clock_time(*seconds, "adjustment keyframe")?;
            if !source.set(timestamp, *value) {
                return Err(format!("Could not set an adjustment keyframe for {property}."));
            }
        }
        let binding = gst_controller::DirectControlBinding::new_absolute(
            &element,
            property,
            &source,
        );
        element
            .add_control_binding(&binding)
            .map_err(|error| format!("Could not attach adjustment automation to {property}: {error}"))?;
    }
    pipeline.set_state(gst::State::Playing).map_err(|error| format!("The adjustment pass could not start: {error}"))?;
    let bus = pipeline.bus().ok_or("The adjustment pass did not create a message bus")?;
    let mut last_progress = -1i32;
    loop {
        if let Some(message) = bus.timed_pop(gst::ClockTime::from_mseconds(200)) {
            use gst::MessageView;
            match message.view() {
                MessageView::Eos(..) => break,
                MessageView::Error(error) => {
                    let detail = error
                        .debug()
                        .map(|debug| format!("{} ({debug})", error.error()))
                        .unwrap_or_else(|| error.error().to_string());
                    let _ = pipeline.set_state(gst::State::Null);
                    return Err(format!("Adjustment pass failed: {detail}"));
                }
                _ => {}
            }
        }
        if let Some(position) = pipeline.query_position::<gst::ClockTime>() {
            let done = position.nseconds() as f64 / 1_000_000_000.0 / (export_end - export_start);
            let progress = (50.0 + done * 50.0).floor().clamp(50.0, 99.0) as i32;
            if progress != last_progress {
                last_progress = progress;
                emit(json!({ "type": "progress", "progress": progress }));
            }
        }
    }
    let _ = pipeline.set_state(gst::State::Null);
    if !final_output.is_file() {
        return Err("The adjustment pass finished without creating an output file.".to_string());
    }
    Ok(())
}

fn stream_codec<T: pbutils::prelude::DiscovererStreamInfoExt>(stream: &T) -> Option<String> {
    stream
        .caps()
        .and_then(|caps| caps.structure(0).map(|structure| structure.name().to_string()))
}

/// A file's audio streams in container order, which is how `audioStream` numbers them.
fn ordered_audio_streams(info: &pbutils::DiscovererInfo) -> Vec<pbutils::DiscovererAudioInfo> {
    // Demuxers number their streams in the stream id; discovery itself has no fixed order.
    let mut streams = info.audio_streams();
    streams.sort_by_key(|stream| stream.stream_id().map(|id| id.to_string()));
    streams
}

fn stream_title(stream: &pbutils::DiscovererAudioInfo) -> Option<String> {
    let tags = stream.tags()?;
    let title = tags.get::<gst::tags::Title>()?.get().trim().to_string();
    (!title.is_empty()).then_some(title)
}

/// The id of an audio stream, or None when the file has no such stream.
fn audio_stream_id(path: &Path, index: u64) -> Result<Option<String>, String> {
    let uri = file_uri(path)?;
    let info = pbutils::Discoverer::new(gst::ClockTime::from_seconds(30))
        .and_then(|discoverer| discoverer.discover_uri(&uri))
        .map_err(|error| format!("Could not inspect media: {error}"))?;
    let streams = ordered_audio_streams(&info);
    let Some(stream) = streams.get(index as usize) else {
        return Ok(None);
    };
    // A stream without a decoder is listed, but never gets an id.
    match stream.stream_id() {
        Some(id) => Ok(Some(id.to_string())),
        None => Err(unreadable_audio(path)),
    }
}

fn unreadable_audio(path: &Path) -> String {
    format!(
        "The audio of {} is in a format this version cannot read. Remove its audio clip or convert the file, then export again.",
        path.display()
    )
}

/// Builds a pipeline that decodes one audio stream of a file into `output`, a pipeline
/// description that starts with an element named `entry`.
fn audio_stream_pipeline(path: &Path, stream_id: String, output: &str) -> Result<gst::Pipeline, String> {
    // Exposing only audio keeps the video stream from being decoded.
    let pipeline = gst::parse::launch(&format!(
        "uridecodebin name=source caps=audio/x-raw expose-all-streams=false {output}"
    ))
    .map_err(|error| format!("Could not prepare the audio: {error}"))?
    .downcast::<gst::Pipeline>()
    .map_err(|_| "The audio pipeline is not valid.")?;
    let source = pipeline.by_name("source").ok_or("The audio pipeline has no source")?;
    let entry = pipeline
        .by_name("entry")
        .and_then(|entry| entry.static_pad("sink"))
        .ok_or("The audio pipeline has no output")?;
    source.set_property("uri", file_uri(path)?);
    let weak = pipeline.downgrade();
    source.connect_pad_added(move |_, pad| {
        if pad.stream_id().as_deref() == Some(stream_id.as_str()) {
            let _ = pad.link(&entry);
            return;
        }
        // The file's other audio streams still have to be drained.
        let sink = gst::ElementFactory::make("fakesink")
            .property("sync", false)
            .property("async", false)
            .build();
        if let (Some(pipeline), Ok(sink)) = (weak.upgrade(), sink) {
            if pipeline.add(&sink).is_ok() && sink.sync_state_with_parent().is_ok() {
                if let Some(target) = sink.static_pad("sink") {
                    let _ = pad.link(&target);
                }
            }
        }
    });
    Ok(pipeline)
}

fn run_audio_pipeline(pipeline: &gst::Pipeline) -> Result<(), String> {
    let bus = pipeline.bus().ok_or("The audio pipeline did not create a message bus")?;
    let result = pipeline
        .set_state(gst::State::Playing)
        .map_err(|error| format!("The audio could not be read: {error}"))
        .and_then(|_| {
            for message in bus.iter_timed(gst::ClockTime::NONE) {
                match message.view() {
                    gst::MessageView::Eos(..) => return Ok(()),
                    gst::MessageView::Error(error) => {
                        return Err(format!("Could not read the audio: {}", error.error()));
                    }
                    _ => {}
                }
            }
            Err("Reading the audio stopped early.".to_string())
        });
    let _ = pipeline.set_state(gst::State::Null);
    result
}

/// Copies one audio stream into its own file, because the preview's media elements can only
/// play a file's first audio stream.
fn extract_audio_stream(path: PathBuf, index: u64, output: &Path) -> Result<(), String> {
    gst::init().map_err(|error| format!("GStreamer could not initialize: {error}"))?;
    let stream_id = audio_stream_id(&path, index)?
        .ok_or_else(|| format!("{} has no audio stream {}.", path.display(), index + 1))?;
    let pipeline = audio_stream_pipeline(
        &path,
        stream_id,
        "audioconvert name=entry ! audioresample ! audio/x-raw,rate=48000,channels=2 ! \
         opusenc bitrate=192000 ! mp4mux faststart=true ! filesink name=file",
    )?;
    pipeline
        .by_name("file")
        .ok_or("The audio pipeline has no output file")?
        .set_property("location", output.to_string_lossy().as_ref());
    run_audio_pipeline(&pipeline)
}

fn probe_media(path: PathBuf) -> Result<Value, String> {
    if !path.is_file() {
        return Err(format!("Media file was not found: {}", path.display()));
    }
    gst::init().map_err(|error| format!("GStreamer could not initialize: {error}"))?;
    let uri = file_uri(&path)?;
    let discoverer = pbutils::Discoverer::new(gst::ClockTime::from_seconds(30))
        .map_err(|error| format!("Could not create media probe: {error}"))?;
    let info = discoverer
        .discover_uri(&uri)
        .map_err(|error| format!("Could not inspect media: {error}"))?;

    let videos = info.video_streams();
    let audios = ordered_audio_streams(&info);
    let video_streams = videos
        .iter()
        .map(|stream| {
            let frame_rate = stream.framerate();
            let fps = if frame_rate.denom() > 0 {
                frame_rate.numer() as f64 / frame_rate.denom() as f64
            } else {
                0.0
            };
            json!({
                "codec": stream_codec(stream),
                "width": stream.width(),
                "height": stream.height(),
                "fps": fps
            })
        })
        .collect::<Vec<_>>();
    let audio_streams = audios
        .iter()
        .map(|stream| {
            json!({
                "codec": stream_codec(stream),
                "title": stream_title(stream),
                "channels": stream.channels(),
                "sampleRate": stream.sample_rate()
            })
        })
        .collect::<Vec<_>>();

    let duration = info
        .duration()
        .map(|value| value.nseconds() as f64 / 1_000_000_000.0)
        .unwrap_or(0.0);
    let video = video_streams.first().cloned().unwrap_or(Value::Null);
    let missing_plugins = info
        .missing_elements_installer_details()
        .into_iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>();
    let probe_result = info.result();
    let decoder_status = match probe_result {
        pbutils::DiscovererResult::Ok => "ready",
        pbutils::DiscovererResult::MissingPlugins => "missing_plugins",
        pbutils::DiscovererResult::Timeout => "timeout",
        pbutils::DiscovererResult::UriInvalid => "invalid_uri",
        pbutils::DiscovererResult::Busy => "busy",
        pbutils::DiscovererResult::Error => "error",
        _ => "unknown",
    };
    let container = info
        .stream_info()
        .and_then(|stream| stream.caps())
        .and_then(|caps| caps.structure(0).map(|structure| structure.name().to_string()));

    Ok(json!({
        "type": "metadata",
        "path": path.to_string_lossy(),
        "duration": duration,
        "hasVideo": !video_streams.is_empty(),
        "hasAudio": !audio_streams.is_empty(),
        "width": video.get("width").and_then(Value::as_u64).unwrap_or(0),
        "height": video.get("height").and_then(Value::as_u64).unwrap_or(0),
        "fps": video.get("fps").and_then(Value::as_f64).unwrap_or(0.0),
        "videoCodec": video.get("codec").cloned().unwrap_or(Value::Null),
        "audioCodecs": audio_streams.iter().filter_map(|stream| stream.get("codec").and_then(Value::as_str).map(str::to_string)).collect::<Vec<_>>(),
        "videoStreams": video_streams,
        "audioStreams": audio_streams,
        "container": container,
        "decoderStatus": decoder_status,
        "missingPlugins": missing_plugins
    }))
}

/// Peak readings per second written by `--peaks`. Must match the timeline's audioLevels.ts.
const PEAKS_PER_SECOND: u64 = 100;

/// Writes the peak level of every 10 ms of one audio stream as interleaved left/right
/// little-endian u16 values, where 32768 is 0 dBFS. A missing stream gives an empty file.
fn write_audio_peaks(path: PathBuf, index: u64, output: &Path) -> Result<(), String> {
    gst::init().map_err(|error| format!("GStreamer could not initialize: {error}"))?;
    let Some(stream_id) = audio_stream_id(&path, index)? else {
        return fs::write(output, []).map_err(|error| format!("Could not save audio levels: {error}"));
    };
    let pipeline = audio_stream_pipeline(
        &path,
        stream_id,
        "audioconvert name=entry ! audio/x-raw,format=F32LE,channels=2,layout=interleaved ! \
         fakesink name=sink sync=false",
    )?;
    let pad = pipeline
        .by_name("sink")
        .and_then(|sink| sink.static_pad("sink"))
        .ok_or("Audio analysis has no output")?;

    struct Analysis {
        peaks: Vec<[f32; 2]>,
        segment: Option<gst::FormattedSegment<gst::ClockTime>>,
        rate: u64,
    }
    let analysis = Arc::new(Mutex::new(Analysis { peaks: Vec::new(), segment: None, rate: 0 }));
    let shared = analysis.clone();
    pad.add_probe(
        gst::PadProbeType::BUFFER | gst::PadProbeType::EVENT_DOWNSTREAM,
        move |_, info| {
            let Ok(mut state) = shared.lock() else {
                return gst::PadProbeReturn::Ok;
            };
            match &info.data {
                Some(gst::PadProbeData::Event(event)) => match event.view() {
                    gst::EventView::Segment(event) => {
                        state.segment = event.segment().downcast_ref::<gst::ClockTime>().cloned();
                    }
                    gst::EventView::Caps(event) => {
                        state.rate = event
                            .caps()
                            .structure(0)
                            .and_then(|caps| caps.get::<i32>("rate").ok())
                            .unwrap_or(0)
                            .max(0) as u64;
                    }
                    _ => {}
                },
                Some(gst::PadProbeData::Buffer(buffer)) => {
                    let start = buffer.pts().and_then(|pts| match &state.segment {
                        Some(segment) => segment.to_stream_time(pts),
                        None => Some(pts),
                    });
                    let (Some(start), Ok(map), true) = (start, buffer.map_readable(), state.rate > 0) else {
                        return gst::PadProbeReturn::Ok;
                    };
                    let rate = state.rate;
                    let first = (start.nseconds() as u128 * rate as u128 + 500_000_000) / 1_000_000_000;
                    for (index, frame) in map.chunks_exact(8).enumerate() {
                        let bucket = ((first as u64 + index as u64) * PEAKS_PER_SECOND / rate) as usize;
                        if bucket >= state.peaks.len() {
                            state.peaks.resize(bucket + 1, [0.0; 2]);
                        }
                        for channel in 0..2 {
                            let at = channel * 4;
                            let sample = f32::from_le_bytes([frame[at], frame[at + 1], frame[at + 2], frame[at + 3]]);
                            let peak = &mut state.peaks[bucket][channel];
                            *peak = peak.max(sample.abs());
                        }
                    }
                }
                _ => {}
            }
            gst::PadProbeReturn::Ok
        },
    );

    run_audio_pipeline(&pipeline)?;

    let analysis = analysis.lock().map_err(|_| "Audio analysis failed.")?;
    if analysis.peaks.is_empty() {
        return Err(unreadable_audio(&path));
    }
    let bytes: Vec<u8> = analysis
        .peaks
        .iter()
        .flatten()
        .flat_map(|peak| ((peak * 32768.0).round().clamp(0.0, 65535.0) as u16).to_le_bytes())
        .collect();
    fs::write(output, bytes).map_err(|error| format!("Could not save audio levels: {error}"))
}

fn main() {
    limits::apply();
    let mut args = std::env::args_os().skip(1);
    if let Some(mode) = args.next() {
        if mode.to_string_lossy() == "--probe" {
            let Some(path) = args.next() else {
                fail("Media path is required for --probe.");
            };
            match probe_media(PathBuf::from(path)) {
                Ok(metadata) => {
                    println!("{metadata}");
                    return;
                }
                Err(error) => fail(error),
            }
        }
        let mode = mode.to_string_lossy();
        if ["--peaks", "--extract-audio", "--thumbnails"].contains(&mode.as_ref()) {
            let (Some(path), Some(index), Some(output)) = (
                args.next(),
                args.next().and_then(|index| index.to_string_lossy().parse::<u64>().ok()),
                args.next(),
            ) else {
                fail(format!("Media path, a number and output path are required for {mode}."));
            };
            // The number is the audio stream, or the quality of the thumbnails.
            let run = match mode.as_ref() {
                "--peaks" => write_audio_peaks,
                "--extract-audio" => extract_audio_stream,
                _ => thumbnails::write,
            };
            match run(PathBuf::from(path), index, Path::new(&output)) {
                Ok(()) => return,
                Err(error) => fail(error),
            }
        }
    }

    let stdin = io::stdin();
    let request: Value = match serde_json::from_reader(stdin.lock()) {
        Ok(request) => request,
        Err(error) => fail(format!("Invalid render request: {error}")),
    };

    emit(json!({ "type": "progress", "progress": 0 }));
    match render(request) {
        Ok(output_path) => emit(json!({
            "type": "complete",
            "progress": 100,
            "outputPath": output_path
        })),
        Err(error) => fail(error),
    }
}
