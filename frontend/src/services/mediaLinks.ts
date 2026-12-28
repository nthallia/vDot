import { useAppStore } from "../stores/appStore";
import { Clip, MediaFile } from "../types";
import { resetFailedAudioPeaks } from "../utils/audioLevels";
import { resetFailedSmoothCopies } from "../utils/smoothMotion";
import { resetFailedThumbnails } from "../utils/thumbnails";
import { getMediaPlaybackUrl } from "./mediaUrl";

/**
 * Projects point to media files where they are on disk; nothing is copied into the project. The
 * files can therefore be moved, renamed or deleted, or sit on a drive that is not connected.
 */

type MediaItem = Partial<Pick<MediaFile, "path" | "_filePath">> &
  Partial<Pick<Clip, "filePath" | "isTextClip" | "isEffectContainer">>;

/** Where a file or clip is on disk, or "" when it has no file. */
export function mediaPathOf(item: MediaItem): string {
  if (item.isTextClip || item.isEffectContainer) return "";
  const path = item._filePath || item.path || item.filePath || "";
  return /^(blob:|data:)/.test(path) ? "" : path;
}

const comparable = (path: string) => path.replace(/\\/g, "/").toLowerCase();
export const isSamePath = (a: string, b: string) => comparable(a) === comparable(b);

const lastSlash = (path: string) => Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
export const fileNameOf = (path: string) => path.slice(lastSlash(path) + 1);
export const folderOf = (path: string) => path.slice(0, Math.max(0, lastSlash(path)));

export function toFileUrl(path: string): string {
  const encoded = encodeURI(path.replace(/\\/g, "/")).replace(/#/g, "%23").replace(/\?/g, "%3F");
  // \\server\share becomes file://server/share
  return encoded.startsWith("//") ? `file:${encoded}` : `file:///${encoded.replace(/^\//, "")}`;
}

/** Lets the app read these files. Returns the ones that cannot be found. */
export async function linkMediaFiles(paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  const found = await window.mediaAPI.linkFiles(paths);
  return paths.filter((_, index) => !found[index]);
}

/** Changes files and clips everywhere, including the undo steps. */
function updateMedia(update: <T extends MediaFile | Clip>(item: T) => T) {
  useAppStore.setState((state) => {
    // Undo steps share most of their clips; keep it that way.
    const done = new Map<Clip, Clip>();
    const updateClip = (clip: Clip) => {
      if (!done.has(clip)) done.set(clip, update(clip));
      return done.get(clip)!;
    };
    return {
      mediaFiles: state.mediaFiles.map(update),
      clips: state.clips.map(updateClip),
      _past: state._past.map((clips) => clips.map(updateClip)),
      _future: state._future.map((clips) => clips.map(updateClip)),
    };
  });
  resetFailedAudioPeaks();
  resetFailedSmoothCopies();
  resetFailedThumbnails();
}

let checks = 0;

/** Looks up all files of the project again and returns the missing ones. */
export async function checkMedia(): Promise<string[]> {
  const check = ++checks;
  const state = useAppStore.getState();
  const paths = new Set([...state.mediaFiles, ...state.clips].map(mediaPathOf).filter(Boolean));
  const missing = await linkMediaFiles([...paths]);
  if (check !== checks) return missing;

  const before = useAppStore.getState().missingMedia;
  const returned = new Set(before.filter((path) => paths.has(path) && !missing.includes(path)));
  if (returned.size > 0) {
    // A new address makes the preview open the file again.
    const version = Date.now();
    updateMedia((item) => {
      const path = mediaPathOf(item);
      return returned.has(path)
        ? { ...item, blobUrl: `${getMediaPlaybackUrl(path)}?v=${version}` }
        : item;
    });
  }
  if (missing.join("\n") !== before.join("\n")) useAppStore.setState({ missingMedia: missing });
  return missing;
}

/** Where a missing file should be now, given where another one went. */
function movedAlong(path: string, from: string, to: string): string[] {
  const split = (value: string) => value.replace(/\\/g, "/").split("/");
  const [old, now, other] = [split(from), split(to), split(path)];
  let same = 0;
  while (
    same < Math.min(old.length, now.length) - 1 &&
    old[old.length - 1 - same].toLowerCase() === now[now.length - 1 - same].toLowerCase()
  ) {
    same++;
  }
  const candidates = [[...now.slice(0, -1), other[other.length - 1]].join("/")];
  const oldRoot = old.slice(0, old.length - same).join("/");
  if (same > 0 && comparable(path).startsWith(`${oldRoot.toLowerCase()}/`)) {
    candidates.unshift(
      [...now.slice(0, now.length - same), ...other.slice(old.length - same)].join("/"),
    );
  }
  return candidates.map((candidate) => (to.includes("\\") ? candidate.replace(/\//g, "\\") : candidate));
}

/**
 * Points the project to the new place of a missing file. Other missing files that moved along
 * with it are found as well. Returns how many files were found.
 */
export async function relinkMedia(path: string, newPath: string): Promise<number> {
  if ((await linkMediaFiles([newPath])).length > 0) throw new Error("The file could not be opened.");
  const moved = new Map([[path, newPath]]);
  for (const other of useAppStore.getState().missingMedia) {
    if (other === path) continue;
    const candidates = movedAlong(other, path, newPath);
    const absent = await linkMediaFiles(candidates);
    const found = candidates.find((candidate) => !absent.includes(candidate));
    if (found) moved.set(other, found);
  }
  updateMedia((item) => {
    const target = moved.get(mediaPathOf(item));
    if (!target) return item;
    const links = { _filePath: target, blobUrl: getMediaPlaybackUrl(target) };
    return "filePath" in item
      ? { ...item, ...links, filePath: toFileUrl(target) }
      : { ...item, ...links, path: toFileUrl(target) };
  });
  useAppStore.getState().syncProjectState();
  await checkMedia();
  return moved.size;
}
