// Collects the licence notices of every Rust crate and npm package that ships in vDot and
// fails the build if one appears whose licence is not known to be fine for a paid,
// closed-source app. GStreamer's own licences are staged by stage-gstreamer.py.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const allowed = new Set([
  "MIT", "MIT-0", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "0BSD", "ISC", "Zlib",
  "Unlicense", "CC0-1.0", "Unicode-3.0", "BSL-1.0", "MPL-2.0",
]);

// "A OR B" needs one acceptable option; "A AND B" needs all of them.
const acceptable = (expression) =>
  expression
    .replace(/[()]/g, "")
    .replace(/ WITH LLVM-exception/g, "")
    .split(/ AND /)
    .every((part) => part.split(/ OR |\s*\/\s*/).some((name) => allowed.has(name.trim())));

const packages = new Map();
for (const manifest of ["src-tauri/Cargo.toml", "src-tauri/render-engine/Cargo.toml"]) {
  const metadata = JSON.parse(
    execFileSync(
      "cargo",
      ["metadata", "--format-version", "1", "--filter-platform", "x86_64-pc-windows-msvc", "--manifest-path", join(root, manifest)],
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  for (const item of metadata.packages) {
    if (!item.source) continue; // vDot's own crates
    packages.set(`${item.name} ${item.version}`, {
      license: item.license ?? "UNKNOWN",
      url: item.repository ?? `https://crates.io/crates/${item.name}`,
      folder: dirname(item.manifest_path),
    });
  }
}
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")).packages;
for (const [path, item] of Object.entries(lock)) {
  if (!path || item.dev) continue;
  const name = path.split("node_modules/").pop();
  packages.set(`${name} ${item.version}`, {
    license: item.license ?? "UNKNOWN",
    url: `https://www.npmjs.com/package/${name}`,
    folder: join(root, path),
  });
}

const rejected = [...packages].filter(([, item]) => !acceptable(item.license));
if (rejected.length) {
  console.error("These packages need a licence review before vDot can ship them:");
  for (const [name, item] of rejected) console.error(`  ${name}: ${item.license}`);
  process.exit(1);
}

const sections = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => {
  const texts = existsSync(item.folder)
    ? readdirSync(item.folder, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^(licen[cs]e|copying|notice|copyright|unlicense)/i.test(entry.name))
        .map((entry) => readFileSync(join(item.folder, entry.name), "utf8").trim())
    : [];
  return [`${"=".repeat(78)}`, name, `License: ${item.license}`, `Source: ${item.url}`, "", ...texts].join("\n");
});
const header = `vDot includes the open-source components listed below, unmodified.

GStreamer and its libraries are used under the LGPL as separate DLLs in the "gstreamer"
folder. You may replace them with your own compatible builds. Their versions are listed in
gstreamer/runtime-manifest.txt and their licences are in gstreamer/licenses. The matching
source code is available from https://gstreamer.freedesktop.org/src/.
`;
mkdirSync(join(root, "src-tauri/runtime"), { recursive: true });
writeFileSync(join(root, "src-tauri/runtime/THIRD-PARTY-NOTICES.txt"), `${header}\n${sections.join("\n\n")}\n`);
console.log(`Wrote notices for ${packages.size} packages.`);
