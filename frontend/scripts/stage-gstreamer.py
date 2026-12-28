from __future__ import annotations

import argparse
import os
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path


PLUGIN_ALLOWLIST = [
    "gstcoreelements.dll",
    "gsttypefindfunctions.dll",
    "gstplayback.dll",
    "gstisomp4.dll",
    "gstmatroska.dll",
    "gstavi.dll",
    "gstwavparse.dll",
    "gstaudioparsers.dll",
    "gstid3demux.dll",
    "gstogg.dll",
    "gstvorbis.dll",
    "gsttheora.dll",
    "gstflac.dll",
    "gstopus.dll",
    "gstdav1d.dll",
    "gstvpx.dll",
    "gstsvtav1.dll",
    "gstaudioconvert.dll",
    "gstaudioresample.dll",
    "gstaudiorate.dll",
    "gstaudiomixer.dll",
    "gstsoundtouch.dll",
    "gstvideoconvertscale.dll",
    "gstvideorate.dll",
    "gstvideofilter.dll",
    "gstgaudieffects.dll",
    "gstcompositor.dll",
    "gstvolume.dll",
    "gstvideobox.dll",
    "gstencoding.dll",
    "gstnle.dll",
    "gstges.dll",
    "gstpango.dll",
    "gstcairo.dll",
    "gstsubparse.dll",
    "gstvideotestsrc.dll",
    "gstaudiotestsrc.dll",
    "gstd3d11.dll",
    "gstmediafoundation.dll",
    "gstvideoparsersbad.dll",
]

LICENSE_DIRECTORIES = [
    "bzip2",
    "cairo",
    "dav1d",
    "expat",
    "flac",
    "fontconfig",
    "freetype",
    "fribidi",
    "glib",
    "gst-devtools-1.0",
    "gst-editing-services-1.0",
    "gst-plugins-bad-1.0",
    "gst-plugins-base-1.0",
    "gst-plugins-rs",
    "gstreamer-1.0",
    "harfbuzz",
    "json-glib",
    "libffi",
    "libogg",
    "libpng",
    "libtheora",
    "libvorbis",
    "libvpx",
    "libxml2",
    "opus",
    "orc",
    "pango",
    "pcre2",
    "pixman",
    "proxy-libintl",
    "soundtouch",
    "svt-av1",
    "zlib",
]

FORBIDDEN_DLLS = (
    "avcodec-", "avformat-", "avfilter-", "avutil-", "swscale-", "swresample-",
    "gstlibav", "x264", "x265", "openh264",
)
SYSTEM_DLLS = {
    "advapi32.dll", "bcrypt.dll", "bcryptprimitives.dll", "cfgmgr32.dll", "clbcatq.dll",
    "combase.dll", "comctl32.dll", "comdlg32.dll", "crypt32.dll", "d3d11.dll", "dcomp.dll",
    "dbghelp.dll", "dnsapi.dll", "dwmapi.dll", "dxgi.dll", "gdi32.dll", "imm32.dll",
    "iphlpapi.dll", "kernel32.dll", "ksuser.dll", "mf.dll", "mfplat.dll", "mfreadwrite.dll",
    "mmdevapi.dll", "mpr.dll", "msdmo.dll", "msvcrt.dll", "ntdll.dll", "ole32.dll", "oleaut32.dll",
    "powrprof.dll", "psapi.dll", "secur32.dll", "setupapi.dll", "shell32.dll", "shlwapi.dll",
    "user32.dll", "userenv.dll", "version.dll", "winmm.dll", "winspool.drv", "ws2_32.dll",
    "wtsapi32.dll", "windowscodecs.dll", "winhttp.dll", "wintrust.dll",
}


def pe_imports(path: Path) -> list[str]:
    data = path.read_bytes()
    if data[:2] != b"MZ":
        return []
    pe_offset = struct.unpack_from("<I", data, 0x3C)[0]
    if data[pe_offset : pe_offset + 4] != b"PE\0\0":
        raise RuntimeError(f"Invalid PE file: {path}")
    section_count = struct.unpack_from("<H", data, pe_offset + 6)[0]
    optional_size = struct.unpack_from("<H", data, pe_offset + 20)[0]
    optional_offset = pe_offset + 24
    magic = struct.unpack_from("<H", data, optional_offset)[0]
    directory_offset = optional_offset + (112 if magic == 0x20B else 96)
    import_rva, import_size = struct.unpack_from("<II", data, directory_offset + 8)
    if not import_rva or not import_size:
        return []

    section_offset = optional_offset + optional_size
    sections = []
    for index in range(section_count):
        offset = section_offset + index * 40
        virtual_size, virtual_address, raw_size, raw_offset = struct.unpack_from("<IIII", data, offset + 8)
        sections.append((virtual_address, max(virtual_size, raw_size), raw_offset))

    def rva_to_offset(rva: int) -> int:
        for virtual_address, size, raw_offset in sections:
            if virtual_address <= rva < virtual_address + size:
                return raw_offset + rva - virtual_address
        raise RuntimeError(f"RVA {rva:#x} is outside PE sections in {path}")

    names = []
    descriptor_offset = rva_to_offset(import_rva)
    while descriptor_offset + 20 <= len(data):
        descriptor = struct.unpack_from("<IIIII", data, descriptor_offset)
        if not any(descriptor):
            break
        name_offset = rva_to_offset(descriptor[3])
        end = data.find(b"\0", name_offset)
        if end < 0:
            raise RuntimeError(f"Invalid import name in {path}")
        names.append(data[name_offset:end].decode("ascii", errors="replace"))
        descriptor_offset += 20
    return names


def plugin_inventory(sdk: Path) -> list[tuple[str, str, str, str, str]]:
    plugin_dir = sdk / "lib" / "gstreamer-1.0"
    inspect = sdk / "bin" / "gst-inspect-1.0.exe"
    env = os.environ.copy()
    env["PATH"] = str(sdk / "bin") + os.pathsep + env.get("PATH", "")
    env["GST_PLUGIN_PATH"] = str(plugin_dir)
    env["GST_PLUGIN_PATH_1_0"] = str(plugin_dir)

    result = []
    for filename in PLUGIN_ALLOWLIST:
        plugin_name = Path(filename).stem.removeprefix("gst")
        inspected = subprocess.run(
            [str(inspect), "--plugin", plugin_name],
            check=True,
            capture_output=True,
            text=True,
            env=env,
        )
        details = inspected.stdout

        def field(name: str) -> str:
            match = re.search(rf"(?m)^\s*{re.escape(name)}\s+(.+?)\s*$", details)
            if not match:
                raise RuntimeError(f"gst-inspect did not report {name!r} for {plugin_name}.")
            return match.group(1).strip()

        result.append((filename, plugin_name, field("Version"), field("License"), field("Source module")))
    return result


def stage_license_texts(sdk: Path, target: Path) -> list[str]:
    source_root = sdk / "share" / "licenses"
    staged_root = target / "licenses"
    staged_root.mkdir(parents=True, exist_ok=True)
    staged = []
    for directory in LICENSE_DIRECTORIES:
        source = source_root / directory
        if not source.is_dir():
            raise RuntimeError(f"GStreamer SDK license directory is missing: {source}")
        shutil.copytree(source, staged_root / directory)
        staged.append(directory)

    # SVT-AV1's BSD licence leaves patents to the separate AOM patent licence, which the SDK
    # does not include. The text is the same one that rav1e publishes.
    patents = Path(__file__).resolve().parent / "licenses" / "rav1e-0.8.1" / "PATENTS"
    if not patents.is_file():
        raise RuntimeError(f"The AOM patent licence text is missing: {patents}")
    aom_target = staged_root / "aom-patent-license-1.0"
    aom_target.mkdir()
    shutil.copy2(patents, aom_target / "PATENTS")
    staged.append(aom_target.name)
    return staged


def main() -> int:
    parser = argparse.ArgumentParser(description="Stage only the approved GStreamer runtime for vDot.")
    parser.add_argument("--sdk-root", required=True, type=Path)
    parser.add_argument("--renderer", required=True, type=Path)
    parser.add_argument("--target", required=True, type=Path)
    args = parser.parse_args()

    sdk = args.sdk_root.resolve()
    renderer = args.renderer.resolve()
    target = args.target.resolve()
    bin_dir = sdk / "bin"
    plugin_dir = sdk / "lib" / "gstreamer-1.0"
    scanner = sdk / "libexec" / "gstreamer-1.0" / "gst-plugin-scanner.exe"
    if not bin_dir.is_dir() or not plugin_dir.is_dir() or not renderer.is_file() or not scanner.is_file():
        raise RuntimeError("The GStreamer SDK, renderer binary, or plugin scanner is missing. Build vdot-renderer first and check the SDK path.")
    if target.name.lower() != "gstreamer" or target.parent.name.lower() != "runtime" or target.parent.parent.name.lower() != "src-tauri":
        raise RuntimeError(f"Refusing to stage runtime outside the generated vDot runtime folder: {target}")

    plugins = {path.name.lower(): path for path in plugin_dir.glob("*.dll")}
    missing = [name for name in PLUGIN_ALLOWLIST if name.lower() not in plugins]
    if missing:
        raise RuntimeError("GStreamer SDK is missing required plugins: " + ", ".join(missing))

    if target.exists():
        shutil.rmtree(target)
    staged_bin = target / "bin"
    staged_plugins = target / "plugins"
    staged_scanner = target / "libexec" / "gstreamer-1.0"
    staged_bin.mkdir(parents=True)
    staged_plugins.mkdir(parents=True)
    staged_scanner.mkdir(parents=True)

    roots = [renderer, scanner, *(plugins[name.lower()] for name in PLUGIN_ALLOWLIST)]
    for plugin in roots[2:]:
        shutil.copy2(plugin, staged_plugins / plugin.name)
    shutil.copy2(scanner, staged_scanner / scanner.name)

    binaries = {path.name.lower(): path for path in bin_dir.iterdir() if path.is_file()}
    system32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"
    pending = list(roots)
    visited: set[Path] = set()
    copied: set[str] = set()
    while pending:
        binary = pending.pop().resolve()
        if binary in visited:
            continue
        visited.add(binary)
        for imported in pe_imports(binary):
            name = imported.lower()
            if name.startswith(("api-ms-win-", "ext-ms-win-")) or name in SYSTEM_DLLS:
                continue
            if any(token in name for token in FORBIDDEN_DLLS):
                raise RuntimeError(f"The approved runtime unexpectedly depends on forbidden FFmpeg or H.264/H.265 encoder library {imported}.")
            dependency = binaries.get(name)
            if dependency is None:
                if (system32 / imported).exists():
                    continue
                raise RuntimeError(f"Could not resolve runtime dependency {imported} required by {binary.name}.")
            if name not in copied:
                shutil.copy2(dependency, staged_bin / dependency.name)
                copied.add(name)
                pending.append(dependency)

    inspected_plugins = plugin_inventory(sdk)
    staged_licenses = stage_license_texts(sdk, target)
    manifest = [
        "GStreamer runtime inventory",
        "",
        f"SDK version: {inspected_plugins[0][2]}",
        "Plugin version, license, and source-module values are read from gst-inspect at staging time.",
        "Selected upstream license texts for plugin modules and runtime dependencies are included under licenses/.",
        "",
        "| Plugin file | Plugin name | Version | License | Source module |",
        "| --- | --- | --- | --- | --- |",
    ]
    manifest.extend(
        f"| {filename} | {plugin_name} | {version} | {license_name} | {source_module} |"
        for filename, plugin_name, version, license_name, source_module in inspected_plugins
    )
    manifest.extend(
        [
            "",
            "Bundled runtime DLLs:",
            *[f"- {name}" for name in sorted(copied)],
            "",
            "Bundled license text directories:",
            *[f"- {name}" for name in staged_licenses],
            "",
            "FFmpeg/libav and H.264/H.265 encoder plugins and runtime libraries are excluded.",
        ]
    )
    (target / "runtime-manifest.txt").write_text("\n".join(manifest) + "\n", encoding="utf-8")
    total = sum(path.stat().st_size for path in target.rglob("*") if path.is_file())
    print(f"Staged {len(PLUGIN_ALLOWLIST)} plugins and {len(copied)} runtime DLLs ({total / 1024 / 1024:.1f} MiB).")
    print("The plugin directory is allowlisted; gst-libav is not staged.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print(f"GStreamer staging failed: {error}", file=sys.stderr)
        raise SystemExit(1)
