//! Small pictures of a video for the timeline and the list of project files.

use crate::file_uri;
use gstreamer as gst;
use gstreamer::prelude::*;
use gstreamer_video as gst_video;
use gstreamer_video::prelude::*;
use std::{fs, path::{Path, PathBuf}};

/// A slow drive can take a while to wake up.
const PATIENCE: gst::ClockTime = gst::ClockTime::from_seconds(20);

/// Most pictures per video, and their height, for each quality in the settings.
fn size(quality: u64) -> (u64, u32) {
    match quality {
        0 => (1, 72),
        1 => (16, 72),
        _ => (60, 144),
    }
}

/// Waits until the picture at a new position has arrived.
fn settle(bus: &gst::Bus) -> Result<(), String> {
    let types = [gst::MessageType::AsyncDone, gst::MessageType::Error, gst::MessageType::Eos];
    match bus.timed_pop_filtered(PATIENCE, &types) {
        Some(message) => match message.view() {
            gst::MessageView::Error(error) => Err(error.error().to_string()),
            _ => Ok(()),
        },
        None => Err("reading it took too long".to_string()),
    }
}

/// Width, height and RGBA pixels of the picture that the pipeline shows.
fn picture(sink: &gst::Element) -> Option<(u32, u32, Vec<u8>)> {
    let sample = sink.property::<Option<gst::Sample>>("last-sample")?;
    let info = gst_video::VideoInfo::from_caps(sample.caps()?).ok()?;
    let frame = gst_video::VideoFrameRef::from_buffer_ref_readable(sample.buffer()?, &info).ok()?;
    let row = info.width() as usize * 4;
    let stride = frame.plane_stride()[0] as usize;
    let pixels = frame.plane_data(0).ok()?;
    let pixels = pixels.chunks(stride).take(info.height() as usize).flat_map(|line| &line[..row]).copied().collect();
    Some((info.width(), info.height(), pixels))
}

/// Writes evenly spaced pictures: width, height and count as 32-bit numbers, then RGBA pixels.
pub fn write(path: PathBuf, quality: u64, output: &Path) -> Result<(), String> {
    gst::init().map_err(|error| format!("GStreamer could not initialize: {error}"))?;
    let (most, height) = size(quality);
    let pipeline = gst::parse::launch(&format!(
        "uridecodebin name=source caps=video/x-raw(ANY) expose-all-streams=false ! videoconvertscale ! \
         video/x-raw,format=RGBA,height={height},pixel-aspect-ratio=1/1 ! videoflip video-direction=auto ! \
         fakesink name=sink sync=false enable-last-sample=true"
    ))
    .map_err(|error| format!("Could not prepare the pictures: {error}"))?
    .downcast::<gst::Pipeline>()
    .map_err(|_| "The picture pipeline is not valid.")?;
    let source = pipeline.by_name("source").ok_or("The picture pipeline has no source")?;
    let sink = pipeline.by_name("sink").ok_or("The picture pipeline has no output")?;
    source.set_property("uri", file_uri(&path)?);
    let bus = pipeline.bus().ok_or("The picture pipeline did not create a message bus")?;

    let read = || -> Result<Vec<u8>, String> {
        pipeline.set_state(gst::State::Paused).map_err(|error| error.to_string())?;
        settle(&bus)?;
        let duration = pipeline.query_duration::<gst::ClockTime>().unwrap_or(gst::ClockTime::ZERO);
        // Two pictures per second are plenty for a short video.
        let count = most.min(duration.mseconds().div_ceil(500)).max(1);
        let mut size = None;
        let mut pixels: Vec<u8> = Vec::new();
        for index in 0..count {
            let position = duration * (2 * index + 1) / (2 * count);
            // The nearest keyframe is close enough and saves decoding everything up to the position.
            let next = pipeline
                .seek_simple(gst::SeekFlags::FLUSH | gst::SeekFlags::KEY_UNIT, position)
                .map_err(|error| error.to_string())
                .and_then(|_| settle(&bus));
            match (picture(&sink), size) {
                (Some((width, height, data)), None) => {
                    size = Some((width, height));
                    pixels.extend(data);
                }
                (Some((width, height, data)), Some(first)) if next.is_ok() && first == (width, height) => {
                    pixels.extend(data);
                }
                // A damaged part of the video repeats the picture before it.
                (_, Some((width, height))) => {
                    let start = pixels.len() - (width * height * 4) as usize;
                    pixels.extend_from_within(start..);
                }
                (None, None) => return Err(next.err().unwrap_or_else(|| "it has no picture".to_string())),
            }
        }
        let (width, height) = size.ok_or("it has no picture")?;
        let header = [width, height, count as u32];
        Ok(header.iter().flat_map(|number| number.to_le_bytes()).chain(pixels).collect())
    };
    let result = read();
    let _ = pipeline.set_state(gst::State::Null);
    let data = result.map_err(|error| format!("No pictures of {}: {error}", path.display()))?;
    fs::write(output, data).map_err(|error| format!("Could not store the pictures: {error}"))
}
