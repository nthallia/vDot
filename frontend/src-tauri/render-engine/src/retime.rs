//! `vdotretime`: gives a clip as many frames per second of source time as the export needs, by
//! mixing neighbouring frames or by building new ones from their motion.
//!
//! The time stamps keep counting in source time. The clip's speed effect runs after this
//! element and stretches the result to the frame rate of the export.

use super::{gst, gst_base, gst_video, motion};
use gst::glib;
use gst::glib::subclass::prelude::*;
use gst::prelude::*;
use gst::subclass::prelude::*;
use gst_base::prelude::*;
use gst_base::subclass::base_transform::GenerateOutputSuccess;
use gst_base::subclass::prelude::*;
use gst_video::prelude::*;
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Clone)]
struct Settings {
    optical_flow: bool,
    rate: gst::Fraction,
}

impl Default for Settings {
    fn default() -> Self {
        Self { optical_flow: false, rate: gst::Fraction::new(30, 1) }
    }
}

struct Frame {
    time: gst::ClockTime,
    picture: gst_video::VideoFrame<gst_video::video_frame::Readable>,
    pyramid: OnceLock<motion::Pyramid>,
}

impl Frame {
    fn planes(&self) -> Vec<motion::Plane<'_>> {
        (0..self.picture.n_planes())
            .map(|plane| motion::Plane {
                data: self.picture.plane_data(plane).unwrap_or(&[]),
                stride: self.picture.plane_stride()[plane as usize] as usize,
                // Planes and components have the same order in I420 and A420.
                width: self.picture.comp_width(plane) as usize,
                height: self.picture.comp_height(plane) as usize,
            })
            .collect()
    }

    fn pyramid(&self) -> &motion::Pyramid {
        self.pyramid.get_or_init(|| {
            let luma = self.planes()[0];
            motion::Pyramid::new(luma.data, luma.stride, luma.width, luma.height)
        })
    }
}

#[derive(Default)]
struct State {
    info: Option<gst_video::VideoInfo>,
    /// The frames received that are still needed, oldest first.
    frames: Vec<Arc<Frame>>,
    motion: Option<motion::Motion>,
    /// Source time of the first output frame, and the number of the next one.
    origin: Option<gst::ClockTime>,
    next: u64,
}

impl State {
    fn clear(&mut self) {
        self.frames.clear();
        self.motion = None;
        self.origin = None;
        self.next = 0;
    }
}

#[derive(Default)]
pub struct VdotRetime {
    settings: Mutex<Settings>,
    state: Mutex<State>,
}

#[glib::object_subclass]
impl ObjectSubclass for VdotRetime {
    const NAME: &'static str = "GstVdotRetime";
    type Type = super::VdotRetime;
    type ParentType = gst_base::BaseTransform;
}

impl ObjectImpl for VdotRetime {
    fn properties() -> &'static [glib::ParamSpec] {
        static PROPERTIES: OnceLock<Vec<glib::ParamSpec>> = OnceLock::new();
        PROPERTIES.get_or_init(|| {
            vec![
                glib::ParamSpecBoolean::builder("optical-flow")
                    .nick("Optical flow")
                    .blurb("Build frames from the motion instead of mixing neighbours")
                    .build(),
                gst::ParamSpecFraction::builder("frames")
                    .nick("Frames")
                    .blurb("Frames per second of source time")
                    .minimum(gst::Fraction::new(1, 1000))
                    .maximum(gst::Fraction::new(10_000, 1))
                    .default_value(gst::Fraction::new(30, 1))
                    .build(),
            ]
        })
    }

    fn set_property(&self, _id: usize, value: &glib::Value, pspec: &glib::ParamSpec) {
        let mut settings = self.settings.lock().unwrap();
        match pspec.name() {
            "optical-flow" => settings.optical_flow = value.get().unwrap_or(false),
            "frames" => settings.rate = value.get().unwrap_or(gst::Fraction::new(30, 1)),
            _ => {}
        }
    }

    fn property(&self, _id: usize, pspec: &glib::ParamSpec) -> glib::Value {
        let settings = self.settings.lock().unwrap();
        match pspec.name() {
            "optical-flow" => settings.optical_flow.to_value(),
            _ => settings.rate.to_value(),
        }
    }
}

impl GstObjectImpl for VdotRetime {}

impl ElementImpl for VdotRetime {
    fn metadata() -> Option<&'static gst::subclass::ElementMetadata> {
        static METADATA: OnceLock<gst::subclass::ElementMetadata> = OnceLock::new();
        Some(METADATA.get_or_init(|| {
            gst::subclass::ElementMetadata::new(
                "vDot frame interpolation",
                "Filter/Effect/Video",
                "Adds in-between frames by blending or optical flow",
                "vDot",
            )
        }))
    }

    fn pad_templates() -> &'static [gst::PadTemplate] {
        static PAD_TEMPLATES: OnceLock<Vec<gst::PadTemplate>> = OnceLock::new();
        PAD_TEMPLATES.get_or_init(|| {
            // Planar formats with the same first planes; A420 keeps transparency.
            let caps = gst_video::VideoCapsBuilder::new()
                .format_list([gst_video::VideoFormat::I420, gst_video::VideoFormat::A420])
                .build();
            [("sink", gst::PadDirection::Sink), ("src", gst::PadDirection::Src)]
                .into_iter()
                .map(|(name, direction)| {
                    gst::PadTemplate::new(name, direction, gst::PadPresence::Always, &caps)
                        .expect("valid frame interpolation pad template")
                })
                .collect()
        })
    }
}

impl BaseTransformImpl for VdotRetime {
    const MODE: gst_base::subclass::BaseTransformMode =
        gst_base::subclass::BaseTransformMode::NeverInPlace;
    const PASSTHROUGH_ON_SAME_CAPS: bool = false;
    const TRANSFORM_IP_ON_PASSTHROUGH: bool = false;

    fn transform_caps(
        &self,
        direction: gst::PadDirection,
        caps: &gst::Caps,
        filter: Option<&gst::Caps>,
    ) -> Option<gst::Caps> {
        let rate = self.settings.lock().unwrap().rate;
        let mut other = caps.clone();
        for structure in other.make_mut().iter_mut() {
            if direction == gst::PadDirection::Sink {
                structure.set("framerate", rate);
            } else {
                structure.set(
                    "framerate",
                    gst::FractionRange::new(
                        gst::Fraction::new(0, 1),
                        gst::Fraction::new(i32::MAX, 1),
                    ),
                );
            }
        }
        Some(match filter {
            Some(filter) => filter.intersect_with_mode(&other, gst::CapsIntersectMode::First),
            None => other,
        })
    }

    fn set_caps(&self, incaps: &gst::Caps, _outcaps: &gst::Caps) -> Result<(), gst::LoggableError> {
        let info = gst_video::VideoInfo::from_caps(incaps)
            .map_err(|_| gst::loggable_error!(gst::CAT_RUST, "Invalid video format"))?;
        // Frames of the old format cannot be mixed with the new ones.
        let _ = self.finish();
        let mut state = self.state.lock().unwrap();
        state.frames.clear();
        state.motion = None;
        state.info = Some(info);
        Ok(())
    }

    fn stop(&self) -> Result<(), gst::ErrorMessage> {
        *self.state.lock().unwrap() = State::default();
        Ok(())
    }

    fn sink_event(&self, event: gst::Event) -> bool {
        match event.view() {
            gst::EventView::Eos(_) => {
                let _ = self.finish();
                self.state.lock().unwrap().clear();
            }
            gst::EventView::Segment(_) => {
                let _ = self.finish();
                self.state.lock().unwrap().clear();
            }
            gst::EventView::FlushStop(_) => self.state.lock().unwrap().clear(),
            _ => {}
        }
        self.parent_sink_event(event)
    }

    fn submit_input_buffer(
        &self,
        is_discont: bool,
        inbuf: gst::Buffer,
    ) -> Result<gst::FlowSuccess, gst::FlowError> {
        self.parent_submit_input_buffer(is_discont, inbuf)?;
        let Some(buffer) = self.take_queued_buffer() else {
            return Ok(gst::FlowSuccess::Ok);
        };
        let start = self
            .obj()
            .segment()
            .downcast_ref::<gst::ClockTime>()
            .and_then(|segment| segment.start())
            .unwrap_or(gst::ClockTime::ZERO);
        let mut state = self.state.lock().unwrap();
        let info = state.info.clone().ok_or(gst::FlowError::NotNegotiated)?;
        let time = match (buffer.pts(), state.frames.last()) {
            (Some(time), _) => time,
            (None, Some(last)) => last.time + interval(info.fps()),
            (None, None) => start,
        };
        if state.frames.last().is_some_and(|last| time <= last.time) {
            return Ok(gst::FlowSuccess::Ok);
        }
        let picture = gst_video::VideoFrame::from_buffer_readable(buffer, &info)
            .map_err(|_| gst::FlowError::Error)?;
        // Counting from the start of the clip puts the frames where the export wants them.
        if state.origin.is_none() {
            state.origin = Some(start);
            let rate = self.settings.lock().unwrap().rate;
            while output_time(start, state.next, rate) < time {
                state.next += 1;
            }
        }
        state.motion = None;
        state.frames.push(Arc::new(Frame { time, picture, pyramid: OnceLock::new() }));
        Ok(gst::FlowSuccess::Ok)
    }

    fn generate_output(&self) -> Result<GenerateOutputSuccess, gst::FlowError> {
        Ok(match self.produce(None)? {
            Some(buffer) => GenerateOutputSuccess::Buffer(buffer),
            None => GenerateOutputSuccess::NoOutput,
        })
    }
}

fn interval(rate: gst::Fraction) -> gst::ClockTime {
    gst::ClockTime::SECOND
        .mul_div_round(rate.denom().max(1) as u64, rate.numer().max(1) as u64)
        .unwrap_or(gst::ClockTime::SECOND)
}

fn output_time(origin: gst::ClockTime, number: u64, rate: gst::Fraction) -> gst::ClockTime {
    origin
        + gst::ClockTime::SECOND
            .mul_div_round(number * rate.denom() as u64, rate.numer() as u64)
            .unwrap_or(gst::ClockTime::ZERO)
}

impl VdotRetime {
    /// Outputs what is still due after the last frame: that frame, for as long as it lasts.
    fn finish(&self) -> Result<(), gst::FlowError> {
        let end = {
            let state = self.state.lock().unwrap();
            let (Some(last), Some(info)) = (state.frames.last(), state.info.as_ref()) else {
                return Ok(());
            };
            let duration = last.picture.buffer().duration().unwrap_or_else(|| interval(info.fps()));
            let stop = self
                .obj()
                .segment()
                .downcast_ref::<gst::ClockTime>()
                .and_then(|segment| segment.stop());
            let end = last.time + duration;
            stop.map_or(end, |stop| stop.min(end))
        };
        while let Some(buffer) = self.produce(Some(end))? {
            self.obj().src_pad().push(buffer)?;
        }
        Ok(())
    }

    /// The next frame, or None until there is enough input for it. `end` is given when no more
    /// input will come.
    fn produce(&self, end: Option<gst::ClockTime>) -> Result<Option<gst::Buffer>, gst::FlowError> {
        let settings = self.settings.lock().unwrap().clone();
        let mut state = self.state.lock().unwrap();
        let state = &mut *state;
        let Some(origin) = state.origin else { return Ok(None) };
        let time = output_time(origin, state.next, settings.rate);
        let next_time = output_time(origin, state.next + 1, settings.rate);
        let Some(last) = state.frames.last() else { return Ok(None) };

        // Mixing a sped-up clip needs all frames up to the next output, not just two.
        let source_step = last.time.saturating_sub(state.frames[0].time);
        let step = next_time - time;
        let averages = !settings.optical_flow
            && state.frames.len() > 1
            && step.nseconds() as f64 * (state.frames.len() - 1) as f64
                > source_step.nseconds() as f64 * 1.05;
        let needed = if averages { next_time } else { time };
        match end {
            None if last.time <= needed => return Ok(None),
            Some(end) if time >= end => return Ok(None),
            _ => {}
        }

        // Drop frames that are entirely in the past.
        let current = state.frames.iter().rposition(|frame| frame.time <= time).unwrap_or(0);
        if current > 0 {
            state.frames.drain(..current);
            state.motion = None;
        }
        let first = state.frames[0].clone();
        let second = state.frames.get(1).cloned();

        let mut buffer = match second {
            None => first.picture.buffer().copy(),
            Some(_) if averages => {
                let used: Vec<_> = state
                    .frames
                    .iter()
                    .filter(|frame| frame.time < next_time)
                    .cloned()
                    .collect();
                let share = 1.0 / used.len() as f32;
                mix(state.info.as_ref(), &used.iter().map(|f| (&**f, share)).collect::<Vec<_>>())?
            }
            Some(second) => {
                let span = (second.time - first.time).nseconds() as f64;
                let t = (time.saturating_sub(first.time).nseconds() as f64 / span).clamp(0.0, 1.0) as f32;
                if t < 0.03 {
                    first.picture.buffer().copy()
                } else if t > 0.97 {
                    second.picture.buffer().copy()
                } else if !settings.optical_flow {
                    mix(state.info.as_ref(), &[(&first, 1.0 - t), (&second, t)])?
                } else {
                    let motion = state.motion.get_or_insert_with(|| {
                        motion::Motion::between(first.pyramid(), second.pyramid())
                    });
                    if motion.is_cut {
                        (if t < 0.5 { &first } else { &second }).picture.buffer().copy()
                    } else {
                        build(state.info.as_ref(), |targets| {
                            motion::in_between(
                                &first.planes(),
                                &second.planes(),
                                (first.pyramid(), second.pyramid()),
                                motion,
                                t,
                                targets,
                            )
                        })?
                    }
                }
            }
        };
        {
            let buffer = buffer.make_mut();
            buffer.set_pts(time);
            buffer.set_dts(gst::ClockTime::NONE);
            buffer.set_duration(step);
        }
        state.next += 1;
        Ok(Some(buffer))
    }
}

/// Makes a new picture and lets `paint` fill its planes.
fn build<F>(info: Option<&gst_video::VideoInfo>, paint: F) -> Result<gst::Buffer, gst::FlowError>
where
    F: FnOnce(&mut [motion::Target]),
{
    let info = info.ok_or(gst::FlowError::NotNegotiated)?;
    let mut data = vec![0u8; info.size()];
    {
        let mut rest = data.as_mut_slice();
        let mut start = 0;
        let mut targets = Vec::new();
        let offsets = info.offset();
        for (plane, &stride) in info.stride().iter().enumerate() {
            let end = offsets.get(plane + 1).copied().unwrap_or(info.size());
            let (part, others) = rest.split_at_mut(end - start);
            targets.push(motion::Target { data: part, stride: stride as usize });
            rest = others;
            start = end;
        }
        paint(&mut targets);
    }
    Ok(gst::Buffer::from_mut_slice(data))
}

/// The weighted sum of a few pictures.
fn mix(
    info: Option<&gst_video::VideoInfo>,
    frames: &[(&Frame, f32)],
) -> Result<gst::Buffer, gst::FlowError> {
    let sources: Vec<_> = frames
        .iter()
        .map(|(frame, share)| (frame.planes(), (share * 65536.0).round() as u32))
        .collect();
    build(info, |targets| {
        for (plane, target) in targets.iter_mut().enumerate() {
            let shape = sources[0].0[plane];
            let length = target.data.len().min(target.stride * shape.height);
            motion::for_each_row(&mut target.data[..length], target.stride, |y, line| {
                let mut sums = vec![32768u32; shape.width];
                for (planes, share) in &sources {
                    let source = planes[plane];
                    let row = &source.data[y * source.stride..y * source.stride + shape.width];
                    for (sum, &value) in sums.iter_mut().zip(row) {
                        *sum += value as u32 * share;
                    }
                }
                for (pixel, sum) in line.iter_mut().zip(sums) {
                    *pixel = (sum >> 16).min(255) as u8;
                }
            });
        }
    })
}
