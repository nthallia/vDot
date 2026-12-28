//! The graphics cards of the computer, and what the hardware settings mean for the parts of the app.

use serde_json::{json, Value};
use std::sync::OnceLock;

/// What the web view starts with unless it is told otherwise (see wry).
const DEFAULT_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// Formats that GStreamer can decode on the graphics card or the processor. H.264 and H.265 always need the card.
const GPU_DECODERS: [&str; 3] = ["vp8", "vp9", "av1"];

/// The settings that the windows were opened with.
static STARTED_WITH: OnceLock<Value> = OnceLock::new();

struct Adapter {
    vendor_id: u32,
    device_id: u32,
    name: String,
    memory: u64,
    is_integrated: bool,
}

impl Adapter {
    fn id(&self) -> String {
        format!("{:04x}:{:04x}", self.vendor_id, self.device_id)
    }

    fn vendor(&self) -> &'static str {
        match self.vendor_id {
            0x10de => "NVIDIA",
            0x1002 | 0x1022 => "AMD",
            0x8086 => "Intel",
            0x5143 | 0x4d4f_4351 => "Qualcomm",
            _ => "Other",
        }
    }
}

#[cfg(target_os = "windows")]
fn adapters() -> windows::core::Result<Vec<Adapter>> {
    use windows::Win32::Graphics::DXCore::*;

    /// # Safety
    /// `T` has to be the type that DXCore documents for this property.
    unsafe fn property<T: Default>(adapter: &IDXCoreAdapter, property: DXCoreAdapterProperty) -> windows::core::Result<T> {
        let mut value = T::default();
        adapter.GetProperty(property, size_of::<T>(), (&raw mut value).cast())?;
        Ok(value)
    }

    let mut found: Vec<Adapter> = Vec::new();
    // SAFETY: plain COM calls; every buffer has the size that is passed along with it.
    unsafe {
        let factory: IDXCoreAdapterFactory = DXCoreCreateAdapterFactory()?;
        let list: IDXCoreAdapterList = factory.CreateAdapterList(&[DXCORE_ADAPTER_ATTRIBUTE_D3D11_GRAPHICS])?;
        for index in 0..list.GetAdapterCount() {
            let adapter: IDXCoreAdapter = list.GetAdapter(index)?;
            // Leaves out the software renderer of Windows.
            if !property::<bool>(&adapter, IsHardware)? {
                continue;
            }
            let mut name = vec![0u8; adapter.GetPropertySize(DriverDescription)?];
            adapter.GetProperty(DriverDescription, name.len(), name.as_mut_ptr().cast())?;
            let hardware: DXCoreHardwareID = property(&adapter, HardwareID)?;
            let adapter = Adapter {
                vendor_id: hardware.vendorID,
                device_id: hardware.deviceID,
                name: String::from_utf8_lossy(&name).trim_end_matches('\0').trim().to_string(),
                memory: property(&adapter, DedicatedAdapterMemory)?,
                is_integrated: property(&adapter, IsIntegrated)?,
            };
            if !found.iter().any(|other| other.id() == adapter.id()) {
                found.push(adapter);
            }
        }
    }
    found.sort_by_key(|adapter| (adapter.is_integrated, std::cmp::Reverse(adapter.memory)));
    Ok(found)
}

#[cfg(not(target_os = "windows"))]
fn adapters() -> Result<Vec<Adapter>, String> {
    Ok(Vec::new())
}

/// The graphics cards, dedicated ones first.
#[tauri::command]
pub async fn get_gpu_info() -> Result<Value, String> {
    let adapters = adapters().map_err(|error| error.to_string())?;
    let gpus: Vec<Value> = adapters
        .iter()
        .map(|adapter| {
            json!({
                "id": adapter.id(),
                "vendorId": adapter.vendor_id,
                "deviceId": adapter.device_id,
                "name": adapter.name,
                "vendor": adapter.vendor(),
                "memoryMB": adapter.memory / (1024 * 1024),
                "isIntegrated": adapter.is_integrated,
            })
        })
        .collect();
    Ok(json!({ "gpus": gpus, "startedWith": STARTED_WITH.get() }))
}

/// The start options of the web view. All windows need the same ones, and they only count at the start.
pub fn browser_args(settings: &Value) -> String {
    let mut args = DEFAULT_BROWSER_ARGS.to_string();
    let hardware_acceleration = settings.get("hardwareAcceleration").and_then(Value::as_bool).unwrap_or(true);
    let chosen = settings.pointer("/gpuPreference/gpuId").and_then(Value::as_str).unwrap_or("auto");
    let _ = STARTED_WITH.set(json!({ "gpuId": chosen, "hardwareAcceleration": hardware_acceleration }));
    if !hardware_acceleration {
        args.push_str(" --disable-gpu");
        return args;
    }
    if chosen != "auto" {
        // The card may be gone since it was chosen.
        if let Some(adapter) = adapters().unwrap_or_default().iter().find(|adapter| adapter.id() == chosen) {
            args.push_str(if adapter.is_integrated {
                " --force_low_power_gpu"
            } else {
                " --force_high_performance_gpu"
            });
        }
    }
    args
}

/// Makes an export decode with the processor where it can, for graphics drivers that cause trouble.
pub fn renderer_ranks(settings: &Value) -> Option<String> {
    if settings.get("useGPU").and_then(Value::as_bool) != Some(false) {
        return None;
    }
    let ranks: Vec<String> = GPU_DECODERS
        .iter()
        .flat_map(|codec| {
            let first = format!("d3d11{codec}dec:NONE");
            // One more decoder for every further graphics card.
            std::iter::once(first).chain((1..4).map(move |card| format!("d3d11{codec}device{card}dec:NONE")))
        })
        .collect();
    Some(ranks.join(","))
}
