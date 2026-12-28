//! What the settings allow this process to use. The app passes both values as environment variables;
//! a missing value or 0 means no limit.

use std::sync::OnceLock;

fn setting(name: &str) -> usize {
    std::env::var(name).ok().and_then(|value| value.parse().ok()).unwrap_or(0)
}

/// Megabytes, 0 without a limit.
pub fn memory_mb() -> usize {
    static LIMIT: OnceLock<usize> = OnceLock::new();
    *LIMIT.get_or_init(|| setting("VDOT_MAX_MEMORY_MB"))
}

/// How many threads can really work at once.
pub fn threads() -> usize {
    static THREADS: OnceLock<usize> = OnceLock::new();
    *THREADS.get_or_init(|| {
        let available = std::thread::available_parallelism().map_or(4, |count| count.get());
        match setting("VDOT_MAX_THREADS") {
            0 => available,
            limit => limit.min(available),
        }
    })
}

/// Keeps the whole process, with the decoders and the encoder, on as many processors as the
/// settings allow. Has to run before anything starts a thread.
pub fn apply() {
    cap_memory();
    #[cfg(windows)]
    if setting("VDOT_MAX_THREADS") > 0 {
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn GetProcessAffinityMask(process: *mut std::ffi::c_void, own: *mut usize, system: *mut usize) -> i32;
            fn SetProcessAffinityMask(process: *mut std::ffi::c_void, mask: usize) -> i32;
        }
        let (mut own, mut system) = (0, 0);
        // SAFETY: plain calls on this process with pointers to live variables.
        unsafe {
            if GetProcessAffinityMask(GetCurrentProcess(), &mut own, &mut system) != 0 {
                let mask = spread(own, threads());
                if mask != 0 && mask != own {
                    SetProcessAffinityMask(GetCurrentProcess(), mask);
                }
            }
        }
    }
}

/// Keeps the part of this process that is in RAM below the limit. Windows moves what has not been
/// used for longest to the disk instead, so a render gets slower but does not fail.
fn cap_memory() {
    #[cfg(windows)]
    if memory_mb() > 0 {
        const HARD_MAXIMUM: u32 = 0x4;
        const SOFT_MINIMUM: u32 = 0x2;
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn SetProcessWorkingSetSizeEx(process: *mut std::ffi::c_void, min: usize, max: usize, flags: u32) -> i32;
        }
        // SAFETY: a plain call on this process.
        let done = unsafe {
            SetProcessWorkingSetSizeEx(GetCurrentProcess(), 1 << 20, memory_mb() << 20, HARD_MAXIMUM | SOFT_MINIMUM)
        };
        if done == 0 {
            eprintln!("[vdot-render] the memory limit could not be set");
        }
    }
}

/// SVT-AV1 options that make the encoder fit the limits; empty when it may do as it likes.
pub fn encoder_parameters(width: u64, height: u64) -> String {
    let threads = if setting("VDOT_MAX_THREADS") > 0 { threads() } else { 0 };
    encoder_parameters_for(threads, memory_mb(), (width * height) as f64 / 1e6)
}

/// The encoder keeps more pictures in memory the more of them it works on at once. The amounts
/// were measured for whole exports at 1080p and 4K, in megabytes.
fn encoder_parameters_for(threads: usize, memory_mb: usize, megapixels: f64) -> String {
    let fits = |base: f64, per_megapixel: f64| {
        memory_mb == 0 || memory_mb as f64 >= base + per_megapixel * megapixels
    };
    let by_threads = match threads {
        1 => 1,
        2..=3 => 2,
        4..=8 => 4,
        _ => 0,
    };
    let by_memory = if fits(2100.0, 560.0) {
        0
    } else if fits(1200.0, 310.0) {
        4
    } else {
        2
    };
    let mut parameters = Vec::new();
    if let Some(level) = [by_threads, by_memory].into_iter().filter(|level| *level > 0).min() {
        parameters.push(format!("lp={level}"));
    }
    if !fits(1000.0, 280.0) {
        // Looking ahead saves some file size, but holds many pictures.
        parameters.push("lookahead=0".to_string());
    }
    parameters.join(":")
}

/// Picks `count` processors. Neighbours usually share a core, so every other one comes first.
fn spread(available: usize, count: usize) -> usize {
    let processors = (0..usize::BITS).step_by(2).chain((1..usize::BITS).step_by(2));
    processors
        .map(|index| 1usize << index)
        .filter(|bit| available & bit != 0)
        .take(count)
        .fold(0, |mask, bit| mask | bit)
}

#[cfg(test)]
mod tests {
    use super::{encoder_parameters_for, spread};

    #[test]
    fn uses_separate_cores_first() {
        assert_eq!(spread(0xff, 3), 0b0001_0101);
        assert_eq!(spread(0xff, 5), 0b0101_0111);
        assert_eq!(spread(0b1100, 8), 0b1100);
    }

    #[test]
    fn encoder_follows_the_tighter_limit() {
        assert_eq!(encoder_parameters_for(0, 0, 8.3), "");
        assert_eq!(encoder_parameters_for(2, 0, 2.1), "lp=2");
        assert_eq!(encoder_parameters_for(0, 2048, 2.1), "lp=4");
        assert_eq!(encoder_parameters_for(1, 2048, 2.1), "lp=1");
        assert_eq!(encoder_parameters_for(6, 1024, 2.1), "lp=2:lookahead=0");
        assert_eq!(encoder_parameters_for(0, 8192, 8.3), "");
    }
}
