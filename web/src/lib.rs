/*
    SPDX-License-Identifier: AGPL-3.0-or-later
    SPDX-FileCopyrightText: 2025-2026 Shomy
*/

use std::cell::RefCell;
use std::io::{self, Write};

use penumbra_mtk::da::xflash::set_rsc_info;
use penumbra_mtk::da::{BootMode, DaProtocol, DownloadProtocol};
use penumbra_mtk::error::PenumbraError;
use penumbra_mtk::hacc::{
    BootControl, BootPartition, Da, DaVersion, OFFSET_SLOT_SUFFIX, Preloader, TryRead, TryWrite,
};
use penumbra_mtk::port::{ConnectionType, PortBackend, PortType};
use penumbra_mtk::storage::{EmmcPartition, UfsInfo, UfsPartition};
use penumbra_mtk::{DevInfoData, Device, MMIO, MtkPort, PartitionKind, SoC, Storage, StorageKind};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "penumbra_usb")]
extern "C" {
    fn penumbra_usb_file_write(ptr: *const u8, len: usize) -> i32;
    fn penumbra_usb_file_read(ptr: *mut u8, len: usize) -> i32;
    fn penumbra_usb_file_select(ptr: *const u8, len: usize) -> i32;
    fn penumbra_usb_file_open_write(ptr: *const u8, len: usize) -> i32;
    fn penumbra_usb_file_close_write() -> i32;
    fn penumbra_usb_progress(read: f64, total: f64);
}

thread_local! {
    static DEVICE: RefCell<Option<Device<'static, PortType>>> = const { RefCell::new(None) };
}

#[derive(Serialize)]
struct PartitionSummary {
    name: String,
    size: u64,
    address: u64,
    kind: String,
}

#[derive(Deserialize)]
struct ResumeInfo {
    hw_code: u16,
    target_config: u32,
    hw_subcode: u16,
    hw_ver: u16,
    sw_ver: u16,
    soc_id: String,
    meid: String,
    da_mode: bool,
}

fn decode_fixed_hex<const N: usize>(hex_str: &str) -> [u8; N] {
    let mut out = [0u8; N];
    if let Ok(bytes) = hex::decode(hex_str) {
        let len = bytes.len().min(N);
        out[..len].copy_from_slice(&bytes[..len]);
    }
    out
}

#[derive(Serialize)]
struct DeviceSummary {
    port_name: String,
    connection_type: String,
    hw_code: u16,
    target_config: u32,
    hw_subcode: u16,
    hw_ver: u16,
    sw_ver: u16,
    soc_id: String,
    meid: String,
    has_da: bool,
    /// Detected DA protocol family.
    da_protocol: Option<String>,
    storage_type: Option<String>,
}

const FILE_BRIDGE_CHUNK: usize = 1024 * 1024;

struct BridgeWriter {
    buf: Vec<u8>,
}

impl BridgeWriter {
    fn new() -> Self {
        Self { buf: Vec::with_capacity(FILE_BRIDGE_CHUNK) }
    }

    fn flush_buf(&mut self) -> io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let status = penumbra_usb_file_write(self.buf.as_ptr(), self.buf.len());
        self.buf.clear();
        if status < 0 {
            return Err(io::Error::other(format!("File write failed ({status})")));
        }
        Ok(())
    }
}

impl Write for BridgeWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if data.is_empty() {
            return Ok(0);
        }
        if self.buf.is_empty() && data.len() >= FILE_BRIDGE_CHUNK {
            let status = penumbra_usb_file_write(data.as_ptr(), data.len());
            if status < 0 {
                return Err(io::Error::other(format!("File write failed ({status})")));
            }
            return Ok(data.len());
        }
        self.buf.extend_from_slice(data);
        if self.buf.len() >= FILE_BRIDGE_CHUNK {
            self.flush_buf()?;
        }
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.flush_buf()
    }
}

fn connection_name(port: &PortType) -> &'static str {
    match port.connection_type() {
        penumbra_mtk::port::ConnectionType::Brom => "BROM",
        penumbra_mtk::port::ConnectionType::Preloader => "Preloader",
        penumbra_mtk::port::ConnectionType::Da => "DA",
    }
}

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
    wasm_logger::init(wasm_logger::Config::default());
}

#[wasm_bindgen]
pub fn connect(
    vid: Option<u16>,
    pid: Option<u16>,
    da_data: Option<Vec<u8>>,
    preloader_data: Option<Vec<u8>>,
    auth_data: Option<Vec<u8>>,
    resume_info: Option<JsValue>,
) -> Result<JsValue, JsValue> {
    DEVICE.with(|cell| *cell.borrow_mut() = None);
    let resume: Option<ResumeInfo> = match resume_info {
        Some(val) if !val.is_null() && !val.is_undefined() => Some(
            serde_wasm_bindgen::from_value(val).map_err(|e| JsValue::from_str(&e.to_string()))?,
        ),
        _ => None,
    };
    let Some(mut port) = PortType::find_and_open(vid, pid, PortBackend::WebUsb)
        .map_err(|e| JsValue::from_str(&e.to_string()))?
    else {
        return Err(JsValue::from_str("No permitted MediaTek WebUSB device"));
    };
    if resume.as_ref().is_some_and(|r| r.da_mode) {
        port.set_connection_type(ConnectionType::Da)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
    }
    let port_name = port.get_port_name();
    let connection_type = connection_name(&port).to_owned();
    let da_protocol = da_data.as_deref().and_then(|bytes| {
        Da::try_read(bytes).ok().and_then(|da| {
            da.entries().next().map(|entry| match entry.version() {
                DaVersion::V5 => "xflash-v5".to_owned(),
                DaVersion::V6 => "xml-v6".to_owned(),
                DaVersion::V3 => "v3-unsupported".to_owned(),
            })
        })
    });
    let has_da = da_protocol.is_some();
    let preloader_bytes = preloader_data.filter(|d| !d.is_empty());
    if let Some(bytes) = &preloader_bytes {
        Preloader::try_read(bytes)
            .map_err(|e| JsValue::from_str(&format!("Invalid preloader file: {e}")))?;
    }
    let mut builder = penumbra_mtk::DeviceBuilder::new(port);
    if let Some(bytes) = da_data.filter(|d| !d.is_empty()) {
        builder = builder.with_da_data(Box::leak(bytes.into_boxed_slice()));
    }
    if let Some(bytes) = preloader_bytes {
        let leaked: &'static [u8] = Box::leak(bytes.into_boxed_slice());
        builder = builder.with_preloader(leaked);
    }
    if let Some(bytes) = auth_data.filter(|d| !d.is_empty()) {
        builder = builder.with_auth(Box::leak(bytes.into_boxed_slice()));
    }
    let mut device = builder.build().map_err(|e| JsValue::from_str(&e.to_string()))?;
    if let Some(r) = resume.filter(|r| r.da_mode && r.hw_code != 0) {
        let dev_info = DevInfoData {
            soc_id: decode_fixed_hex(&r.soc_id),
            meid: decode_fixed_hex(&r.meid),
            chip: SoC::try_from_hwcode(r.hw_code),
            hw_code: r.hw_code,
            hw_subcode: r.hw_subcode,
            hw_ver: r.hw_ver,
            sw_ver: r.sw_ver,
            partitions: vec![],
            target_config: r.target_config,
            bootctrl: None,
        };
        device.reinit(dev_info).map_err(|e| JsValue::from_str(&e.to_string()))?;
    } else {
        device.init().map_err(|e| JsValue::from_str(&e.to_string()))?;
    }
    let storage_type = device.get_storage().map(|storage| storage.as_str().to_owned());
    let info = device.devinfo();
    let data = info.data();
    let storage_type = storage_type;
    let summary = DeviceSummary {
        port_name,
        connection_type,
        hw_code: data.hw_code,
        target_config: data.target_config,
        hw_subcode: data.hw_subcode,
        hw_ver: data.hw_ver,
        sw_ver: data.sw_ver,
        soc_id: hex::encode(&data.soc_id),
        meid: hex::encode(&data.meid),
        has_da,
        da_protocol,
        storage_type,
    };
    DEVICE.with(|cell| *cell.borrow_mut() = Some(device));
    serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub fn shutdown() -> Result<(), JsValue> {
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.shutdown().map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn reboot(mode: &str) -> Result<(), JsValue> {
    let boot_mode = match mode {
        "normal" => BootMode::Normal,
        "fastboot" => BootMode::Fastboot,
        "test" => BootMode::Test,
        "meta" => BootMode::Meta,
        _ => return Err(JsValue::from_str("Unsupported reboot mode")),
    };
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.reboot(boot_mode).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[derive(Serialize)]
struct ActiveSlotSummary {
    slot: String,
    changed: bool,
}

#[derive(Serialize)]
struct StorageInfoSummary {
    storage_type: String,
    partition_count: usize,
    total_size: u64,
    block_size: u32,
    boot1_size: u64,
    boot2_size: u64,
    user_size: u64,
    rpmb_size: u64,
    cid: String,
    emmc_gp: Option<[u64; 4]>,
}

fn slot_label(slot: BootPartition) -> String {
    match slot {
        BootPartition::A => "A".to_owned(),
        BootPartition::B => "B".to_owned(),
    }
}

#[wasm_bindgen]
pub fn get_active_slot() -> Result<JsValue, JsValue> {
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let bootctrl = device.get_bootctrl().map_err(|e| {
            JsValue::from_str(&format!(
                "Couldn't retrieve boot control info. The device may not support AB slots ({e})"
            ))
        })?;
        let summary =
            ActiveSlotSummary { slot: slot_label(bootctrl.get_active_slot()), changed: false };
        serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn set_active_slot(slot: &str) -> Result<JsValue, JsValue> {
    let new_slot = match slot.trim().to_ascii_lowercase().as_str() {
        "a" => BootPartition::A,
        "b" => BootPartition::B,
        _ => return Err(JsValue::from_str("Invalid boot slot. Expected 'a' or 'b'.")),
    };
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let mut bootctrl = device.get_bootctrl().map_err(|e| {
            JsValue::from_str(&format!(
                "Couldn't retrieve boot control info. The device may not support AB slots ({e})"
            ))
        })?;
        if bootctrl.get_active_slot() == new_slot {
            let summary = ActiveSlotSummary { slot: slot_label(new_slot), changed: false };
            return serde_wasm_bindgen::to_value(&summary)
                .map_err(|e| JsValue::from_str(&e.to_string()));
        }
        bootctrl.set_active_slot(new_slot);
        let mut new_data = [0u8; OFFSET_SLOT_SUFFIX + size_of::<BootControl>()];
        bootctrl
            .try_write(&mut new_data[OFFSET_SLOT_SUFFIX..])
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        device
            .write_partition("misc", new_data.len() as u64, &new_data[..], |_, _| {})
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        device.devinfo().set_bootctrl(bootctrl);
        let summary = ActiveSlotSummary { slot: slot_label(new_slot), changed: true };
        serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn get_storage_info() -> Result<JsValue, JsValue> {
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let storage = device.get_storage().ok_or_else(|| {
            JsValue::from_str("Cannot retrieve storage information from the device.")
        })?;
        let partition_count = device.partitions_iter().count();
        let (cid, emmc_gp) = match &storage {
            StorageKind::Emmc(emmc) => (
                hex::encode(emmc.info.cid),
                Some([
                    emmc.info.gp1_size,
                    emmc.info.gp2_size,
                    emmc.info.gp3_size,
                    emmc.info.gp4_size,
                ]),
            ),
            StorageKind::Ufs(ufs) => {
                let cid = match &ufs.info {
                    UfsInfo::V1(v1) => hex::encode(v1.cid),
                    UfsInfo::V2(v2) => hex::encode(v2.cid),
                };
                (cid, None)
            }
        };
        let summary = StorageInfoSummary {
            storage_type: storage.as_str().to_owned(),
            partition_count,
            total_size: storage.total_size(),
            block_size: storage.block_size(),
            boot1_size: storage.get_pl1_size(),
            boot2_size: storage.get_pl2_size(),
            user_size: storage.get_user_size(),
            rpmb_size: storage.get_rpmb_size(),
            cid,
            emmc_gp,
        };
        serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn list_partitions() -> Result<JsValue, JsValue> {
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let parts: Vec<PartitionSummary> = device
            .partitions()
            .into_iter()
            .map(|p| PartitionSummary {
                name: p.name,
                size: p.size,
                address: p.address,
                kind: p.kind.into(),
            })
            .collect();
        serde_wasm_bindgen::to_value(&parts).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[derive(Serialize)]
struct BulkTransferSummary {
    count: usize,
    total_bytes: u64,
}

#[wasm_bindgen]
pub fn read_all_partitions(skip: JsValue) -> Result<JsValue, JsValue> {
    let skip_names: Vec<String> = if skip.is_null() || skip.is_undefined() {
        Vec::new()
    } else {
        serde_wasm_bindgen::from_value(skip).map_err(|e| JsValue::from_str(&e.to_string()))?
    };
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let targets: Vec<_> =
            device.partitions().into_iter().filter(|p| !skip_names.contains(&p.name)).collect();
        if targets.is_empty() {
            return Err(JsValue::from_str("No partitions selected to read"));
        }
        let total_bytes: u64 = targets.iter().map(|p| p.size).sum();
        let mut bytes_done: u64 = 0;
        for part in &targets {
            let open_status = penumbra_usb_file_open_write(part.name.as_ptr(), part.name.len());
            if open_status < 0 {
                return Err(JsValue::from_str(&format!(
                    "Failed to create output file for '{}' ({open_status})",
                    part.name
                )));
            }
            let mut writer = BridgeWriter::new();
            let mut progress = |read: u64, _total: u64| {
                penumbra_usb_progress((bytes_done + read) as f64, total_bytes as f64);
            };
            if let Err(e) = device.read_partition(&part.name, &mut writer, &mut progress) {
                let _ = penumbra_usb_file_close_write();
                return Err(JsValue::from_str(&e.to_string()));
            }
            if let Err(e) = writer.flush() {
                let _ = penumbra_usb_file_close_write();
                return Err(JsValue::from_str(&e.to_string()));
            }
            let close_status = penumbra_usb_file_close_write();
            if close_status < 0 {
                return Err(JsValue::from_str(&format!(
                    "Failed to close output file for '{}' ({close_status})",
                    part.name
                )));
            }
            bytes_done += part.size;
        }
        let summary = BulkTransferSummary { count: targets.len(), total_bytes };
        serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn write_all_partitions(file_sizes: JsValue, ignore_missing: bool) -> Result<JsValue, JsValue> {
    let file_sizes: std::collections::HashMap<String, u64> =
        serde_wasm_bindgen::from_value(file_sizes)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
    if file_sizes.is_empty() {
        return Err(JsValue::from_str("No partition image files selected"));
    }
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let device_parts = device.partitions();
        for name in file_sizes.keys() {
            if !device_parts.iter().any(|p| p.name == *name) && !ignore_missing {
                return Err(JsValue::from_str(&format!(
                    "Partition '{name}' does not exist on the connected device"
                )));
            }
        }
        let mut plan: Vec<(String, u64)> = Vec::new();
        for part in &device_parts {
            let Some(&size) = file_sizes.get(&part.name) else {
                continue;
            };
            if size == 0 {
                return Err(JsValue::from_str(&format!("Image file for '{}' is empty", part.name)));
            }
            if size > part.size {
                return Err(JsValue::from_str(&format!(
                    "Image size ({size} bytes) exceeds partition '{}' size ({} bytes)",
                    part.name, part.size
                )));
            }
            select_scatter_file(&part.name).map_err(|e| JsValue::from_str(&e.to_string()))?;
            plan.push((part.name.clone(), size));
        }
        if plan.is_empty() {
            return Err(JsValue::from_str("No matching partitions found to write"));
        }
        let total_bytes: u64 = plan.iter().map(|(_, s)| *s).sum();
        let mut bytes_done: u64 = 0;
        for (name, size) in &plan {
            select_scatter_file(name).map_err(|e| JsValue::from_str(&e.to_string()))?;
            let mut reader = BridgeReader { remaining: *size };
            let mut progress = |written: u64, _total: u64| {
                penumbra_usb_progress((bytes_done + written) as f64, total_bytes as f64);
            };
            device
                .write_partition(name, *size, &mut reader, &mut progress)
                .map_err(|e| JsValue::from_str(&e.to_string()))?;
            bytes_done += *size;
        }
        let summary = BulkTransferSummary { count: plan.len(), total_bytes };
        serde_wasm_bindgen::to_value(&summary).map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn read_partition(name: &str) -> Result<(), JsValue> {
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        let mut writer = BridgeWriter::new();
        let mut progress = |read: u64, total: u64| penumbra_usb_progress(read as f64, total as f64);
        device
            .read_partition(name, &mut writer, &mut progress)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        writer.flush().map_err(|e| JsValue::from_str(&e.to_string()))?;
        Ok(())
    })
}

#[derive(Serialize)]
struct ScatterEntry {
    name: String,
    file: String,
    size: u64,
    download: bool,
    storage_type: String,
}

fn select_scatter_file(path: &str) -> io::Result<()> {
    let status = penumbra_usb_file_select(path.as_ptr(), path.len());
    if status < 0 {
        Err(io::Error::other(format!("No local image selected for '{path}'")))
    } else {
        Ok(())
    }
}

#[wasm_bindgen]
pub fn inspect_scatter(xml: &str) -> Result<JsValue, JsValue> {
    let scatter = penumbra_mtk::da::ScatterFile::from_xml(xml)
        .map_err(|e| JsValue::from_str(&e.to_string()))?;
    let entries: Vec<_> = scatter
        .partitions()
        .iter()
        .filter_map(|p| {
            Some(ScatterEntry {
                name: p.part.name.clone(),
                file: p.path.as_ref()?.to_string_lossy().into_owned(),
                size: p.part.size,
                download: p.download,
                storage_type: format!("{:?}", p.storage).to_ascii_uppercase(),
            })
        })
        .collect();
    serde_wasm_bindgen::to_value(&entries).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[wasm_bindgen]
pub fn flash_scatter(xml: &str, file_sizes: JsValue) -> Result<(), JsValue> {
    let file_sizes: std::collections::HashMap<String, u64> =
        serde_wasm_bindgen::from_value(file_sizes)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        let scatter = penumbra_mtk::da::ScatterFile::from_xml(xml)
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let device_parts = device.partitions();
        let storage_parts: Vec<_> = match device.get_storage().map(|s| s.kind()) {
            Some(kind) => {
                let by_storage = scatter.partitions_by_storage(kind);
                if by_storage.is_empty() {
                    scatter.partitions().iter().collect()
                } else {
                    by_storage
                }
            }
            None => scatter.partitions().iter().collect(),
        };
        let mut plan = Vec::new();
        let mut total_bytes: u64 = 0;
        for p in storage_parts.into_iter().filter(|p| p.download) {
            let path = p.path.as_ref().ok_or_else(|| {
                JsValue::from_str(&format!("Missing scatter image for {}", p.part.name))
            })?;
            let key = path.to_string_lossy().into_owned();
            let &size = file_sizes.get(&key).ok_or_else(|| {
                JsValue::from_str(&format!("No local image selected for '{key}'"))
            })?;
            if size == 0 {
                return Err(JsValue::from_str(&format!("Image file '{key}' is empty")));
            }
            // Validate size when the partition is known.
            if let Some(part) = device_parts.iter().find(|d| d.name == p.part.name)
                && size > part.size
            {
                return Err(JsValue::from_str(&format!(
                    "Image size ({size} bytes) exceeds device partition '{}' size ({} bytes)",
                    p.part.name, part.size
                )));
            }
            select_scatter_file(&key).map_err(|e| JsValue::from_str(&e.to_string()))?;
            total_bytes = total_bytes
                .checked_add(size)
                .ok_or_else(|| JsValue::from_str("Total scatter size overflow"))?;
            plan.push((p.part.name.clone(), key, size, p.part.address, p.part.kind));
        }
        if plan.is_empty() {
            return Err(JsValue::from_str(&PenumbraError::ScatterFileNoParts.to_string()));
        }

        // Flash XML scatter partitions sequentially on wasm32.
        let is_xml = device
            .with_protocol(|protocol, _| Ok(matches!(protocol, DaProtocol::V6(_))))
            .map_err(|e| JsValue::from_str(&e.to_string()))?;
        if is_xml {
            penumbra_usb_progress(0.0, total_bytes as f64);
            let mut global_written: u64 = 0;
            for (name, key, size, address, kind) in plan {
                select_scatter_file(&key).map_err(|e| JsValue::from_str(&e.to_string()))?;
                let mut reader = BridgeReader { remaining: size };
                let mut progress = |written: u64, _total: u64| {
                    penumbra_usb_progress(
                        global_written.saturating_add(written) as f64,
                        total_bytes as f64,
                    );
                };
                let is_boot_region = matches!(
                    kind,
                    PartitionKind::Emmc(EmmcPartition::Boot1 | EmmcPartition::Boot2)
                        | PartitionKind::Ufs(
                            UfsPartition::Lu0 | UfsPartition::Lu1 | UfsPartition::Lu0Lu1
                        )
                );
                let in_device_gpt = device_parts.iter().any(|d| d.name == name);
                let res = if !in_device_gpt && is_boot_region {
                    device.with_protocol(|protocol, port| {
                        protocol.write_flash(port, address, size, kind, &mut reader, &mut progress)
                    })
                } else {
                    device.write_partition(&name, size, &mut reader, &mut progress)
                };
                res.map_err(|e| JsValue::from_str(&format!("Failed to flash '{name}': {e}")))?;
                global_written = global_written.saturating_add(size);
            }
            penumbra_usb_progress(total_bytes as f64, total_bytes as f64);
            return Ok(());
        }

        let mut reader_source = |path: &str| -> penumbra_mtk::Result<(BridgeReader, u64)> {
            select_scatter_file(path)?;
            let &size = file_sizes
                .get(path)
                .ok_or(penumbra_mtk::error::PenumbraError::InvalidScatterFile)?;
            Ok((BridgeReader { remaining: size }, size))
        };
        let mut writer_sink =
            |_path: &str| -> penumbra_mtk::Result<BridgeWriter> { Ok(BridgeWriter::new()) };
        let mut progress = |done: u64, total: u64| penumbra_usb_progress(done as f64, total as f64);
        device
            .flash_scatter(xml, &mut reader_source, &mut writer_sink, &mut progress)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

/// Flash an RSC image.
#[wasm_bindgen]
pub fn flash_rsc(name: &str, size: u64) -> Result<(), JsValue> {
    if size == 0 {
        return Err(JsValue::from_str("Image file is empty"));
    }
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let Some(part) = device.get_partition_active(name) else {
            return Err(JsValue::from_str(&format!("Unknown partition '{name}'")));
        };
        if size > part.size {
            return Err(JsValue::from_str(&format!(
                "Image size ({size} bytes) exceeds partition '{}' size ({} bytes)",
                part.name, part.size
            )));
        }
        let mut reader = BridgeReader { remaining: size };
        let mut progress =
            |written: u64, total: u64| penumbra_usb_progress(written as f64, total as f64);
        device
            .with_protocol(|protocol, port| {
                let DaProtocol::V5(xflash) = protocol else {
                    return Err(PenumbraError::WrongProtocolVersion.into());
                };
                set_rsc_info(xflash, port, &part.name, size, &mut reader, &mut progress)
            })
            .map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

#[wasm_bindgen]
pub fn flash_partition(name: &str, size: u64) -> Result<(), JsValue> {
    if size == 0 {
        return Err(JsValue::from_str("Image file is empty"));
    }
    DEVICE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let device = guard.as_mut().ok_or_else(|| JsValue::from_str("Device not connected"))?;
        device.ensure_da_mode().map_err(|e| JsValue::from_str(&e.to_string()))?;
        let part = device
            .partitions()
            .into_iter()
            .find(|p| p.name == name)
            .ok_or_else(|| JsValue::from_str(&format!("Unknown partition '{name}'")))?;
        if size > part.size {
            return Err(JsValue::from_str(&format!(
                "Image size ({size} bytes) exceeds partition '{}' size ({} bytes)",
                part.name, part.size
            )));
        }
        let mut reader = BridgeReader { remaining: size };
        let mut progress =
            |written: u64, total: u64| penumbra_usb_progress(written as f64, total as f64);
        device
            .write_partition(name, size, &mut reader, &mut progress)
            .map_err(|e| JsValue::from_str(&e.to_string()))
    })
}

struct BridgeReader {
    remaining: u64,
}

impl std::io::Read for BridgeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 || buf.is_empty() {
            return Ok(0);
        }
        let len = buf.len().min(FILE_BRIDGE_CHUNK).min(self.remaining as usize);
        let status = penumbra_usb_file_read(buf.as_mut_ptr(), len);
        if status < 0 {
            return Err(io::Error::other(format!("File read failed ({status})")));
        }
        if status == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "Image file ended before declared size",
            ));
        }
        self.remaining -= status as u64;
        Ok(status as usize)
    }
}

#[wasm_bindgen]
pub fn source_url() -> String {
    "https://github.com/shomykohai/penumbra".to_owned()
}
