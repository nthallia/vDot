<div align="center">
    <img width="128" height="128" src="./docs/app-icon.png" alt="vDot logo">
    <h1>vDot</h1>
    <p><em>Free, open-source desktop video editor written in Rust.</em></p>
    <p>
        <a href="https://github.com/nthallia/vDot/releases/latest"><img src="https://img.shields.io/github/v/release/nthallia/vDot?label=latest%20release" alt="Latest release"></a>
        <img src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078D6" alt="Windows 10 and 11">
        <img src="https://img.shields.io/badge/built%20with-Rust-B7410E?logo=rust&logoColor=white" alt="Built with Rust">
        <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
        <a href="https://ko-fi.com/nathallia"><img src="https://img.shields.io/badge/support-Ko--fi-FF5E5B?logo=kofi&logoColor=white" alt="Support on Ko-fi"></a>
    </p>
    <p>
        <a href="https://github.com/nthallia/vDot/issues"><img src="https://img.shields.io/github/issues-raw/nthallia/vDot" alt="Issues"></a>
        <img src="https://img.shields.io/github/last-commit/nthallia/vDot" alt="Last commit">
        <a href="https://github.com/nthallia/vDot/network/members"><img src="https://img.shields.io/github/forks/nthallia/vDot?style=flat&logo=github&logoColor=white" alt="Forks"></a>
        <a href="https://github.com/nthallia/vDot/stargazers"><img src="https://img.shields.io/github/stars/nthallia/vDot?style=social" alt="GitHub stars"></a>
    </p>
</div>

<img src="./docs/screenshot-timeline.png" width="100%" alt="The vDot editor with a project on the timeline">

## 🎬 About

vDot is a video editor for Windows. Export any video to royalty-free codecs (AV1, etc.) without worrying about licensing. Everything runs on your own computer, with no account and no upload.

### 🔗 Quick Links

- [Download the latest release](https://github.com/nthallia/vDot/releases/latest)
- [Report a bug or suggest a feature](https://github.com/nthallia/vDot/issues)
- [Support the project on Ko-fi](https://ko-fi.com/nathallia)

### 💡 Why I built this

This started as my bachelor’s thesis. The first version was a slow Electron + Node.js + C# + FFmpeg app. I later rewrote everything from scratch in Rust with a custom rendering backend (no FFmpeg) so I could focus on clean, royalty-free output formats like AV1.

I spent many months on it and even bought a second PC just for development. Any support means a lot.

## ✨ Features

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎞️ Multi-track Timeline</h3>
      <p>Arrange video, audio and text on as many tracks as you need, with pictures of the video right on the clips.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🔓 Royalty-free Export</h3>
      <p>Export to MP4 or MKV with AV1 video and Opus audio. No FFmpeg dependency.</p>
    </td>
  </tr>

  <tr>
    <td width="50%" valign="top">
      <h3>📥 Easy Import</h3>
      <p>Import almost any .mp4 or .mkv. Projects use your files where they are, without copying them.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🎙️ Separate Audio Tracks</h3>
      <p>Recordings with the game and the microphone in separate streams get a track for each.</p>
    </td>
  </tr>

  <tr>
    <td width="50%" valign="top">
      <h3>🔊 Real Audio Levels</h3>
      <p>See how loud every clip is on the timeline, with its peak in dB.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🎨 Effects and Colour</h3>
      <p>Fades, blur, colour, vignette, sharpening and more, for one clip or for everything below an effect container.</p>
    </td>
  </tr>

  <tr>
    <td width="50%" valign="top">
      <h3>🐌 Smooth Slow Motion</h3>
      <p>Change the speed of a clip and let vDot calculate the pictures in between.</p>
    </td>
    <td width="50%" valign="top">
      <h3>📦 Portable Projects</h3>
      <p>Save a project together with all its files in one folder and open it on another computer.</p>
    </td>
  </tr>

  <tr>
    <td width="50%" valign="top">
      <h3>⚙️ Your Hardware, Your Rules</h3>
      <p>Choose the graphics card, and how many processor threads and how much memory an export may use.</p>
    </td>
    <td width="50%" valign="top">
      <h3>🌗 Dark and Light</h3>
      <p>Two themes, three layouts and colour-blind modes.</p>
    </td>
  </tr>
</table>

## 🖼️ Preview App Pages

<details>
<summary>Show all pages</summary>

<h3>Export</h3>
<img src="./docs/screenshot-export.png" width="100%" alt="Export window">

<h3>Projects</h3>
<img src="./docs/screenshot-projects.png" width="100%" alt="Project list">

<h3>Settings</h3>
<img src="./docs/screenshot-settings.png" width="100%" alt="Settings">

<h3>Light theme</h3>
<img src="./docs/screenshot-light.png" width="100%" alt="Editor in the light theme">

</details>

## 📦 Install vDot

vDot is available for **Windows 10 and 11** (64-bit).

1. Download `vDot_1.0.0_x64-setup.exe` from the [latest release](https://github.com/nthallia/vDot/releases/latest).
2. Run it. The installer is not signed yet, so Windows may show a warning: choose **More info**, then **Run anyway**.

## 🚧 Current Status

- Early public version
- Major UI bugs still exist (but are fixable)
- AV1 rendering is slow because the codec is relatively new

### Roadmap

- [ ] Fix major UI bugs
- [ ] Improve AV1 encoding speed
- [ ] More export presets
- [ ] Better timeline performance

## ☕ Support the Project

If you find this useful, consider supporting me on Ko-fi. It helps cover the second PC and future development time.

[![Ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/nathallia)

## 🤝 Contributing

Bug reports, ideas and pull requests are welcome. For a bug, please [open an issue](https://github.com/nthallia/vDot/issues) with the steps that lead to it and your Windows version. For a bigger change, open an issue first so we can talk about it.

## 📂 Project Structure

### **frontend/src/** - The editor (React and TypeScript)

- **components/** - Timeline, preview, effects, export and settings
- **services/** - Projects and links to media files
- **stores/** - State of the editor and the settings
- **utils/** - Audio levels, thumbnails, timecode and smooth motion

### **frontend/public/** - Welcome screen, splash screen and project list

### **frontend/src-tauri/** - The desktop app (Rust, Tauri)

- **src/** - Windows, files, settings, and starting the renderer
- **render-engine/** - The renderer (Rust, GStreamer), which runs as its own program

### **frontend/scripts/** - Builds the renderer, the licence notices and the installer

## 🛠️ Running from Source

### Prerequisites

- [Node.js](https://nodejs.org) 20 or newer
- [Rust](https://rustup.rs) with the MSVC toolchain
- [GStreamer](https://gstreamer.freedesktop.org/download/) 1.28 or newer, the MSVC 64-bit version with its development files
- [Python](https://www.python.org) 3.9 or newer

### Quick Start

1. **Clone the repository**

   ```sh
   git clone https://github.com/nthallia/vDot.git
   cd vDot/frontend
   ```

2. **Install the dependencies**

   ```sh
   npm install
   ```

3. **Run the app**

   ```sh
   npm run tauri:dev
   ```

4. **Build the installer**

   ```sh
   npm run tauri:build
   ```

   It ends up in `frontend/src-tauri/target/release/bundle/nsis`.

> **Note:** If GStreamer is not in its usual folder, set `GSTREAMER_1_0_ROOT_MSVC_X86_64` to where it is.

## 📝 License

Licensed under [MIT](./LICENSE) - 2026 nthallia

vDot uses GStreamer and other open-source software. Their notices and licences come with the installer.

---

<div align="center">
    <sub>Built with ❤️ by <a href="https://github.com/nthallia">nthallia</a></sub>
</div>
