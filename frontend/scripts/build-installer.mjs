// Builds the installer. Rust writes the paths of source files into programs, which would put the
// name of the Windows user in the download, so the home folder is replaced by "~".
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";

const { status } = spawnSync("npx tauri build", {
  shell: true,
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: `--remap-path-prefix=${homedir()}=~` },
});
process.exit(status ?? 1);
