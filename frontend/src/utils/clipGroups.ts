import { useAppStore } from "../stores/appStore";
import type { Clip, MediaFile } from "../types";

// A video clip and the audio clips made from its file move, trim and split together. Every audio
// clip points at its video through linkedClipId; the video points at its first audio clip.

let idCounter = 0;
const newId = (isAudio: boolean | undefined) =>
  `${isAudio ? "audio" : "clip"}-${Date.now()}-${++idCounter}`;

/** The other clips that are linked to this one. */
export const getLinkedClips = (clips: Clip[], clip: Clip | null | undefined): Clip[] => {
  if (!clip) return [];
  const video = clip.isAudioClip
    ? clips.find((c) => !c.isAudioClip && c.id === clip.linkedClipId)
    : clip;
  if (!video) return [];
  return clips.filter(
    (c) =>
      c.id !== clip.id &&
      (c.id === video.id ||
        (c.isAudioClip && (c.linkedClipId === video.id || c.id === video.linkedClipId))),
  );
};

/** Points videos whose first audio clip is gone at another of their audio clips. */
export const repairLinks = (clips: Clip[]): Clip[] => {
  const ids = new Set(clips.map((c) => c.id));
  return clips.map((clip) => {
    if (!clip.linkedClipId || ids.has(clip.linkedClipId)) return clip;
    const other = clip.isAudioClip
      ? undefined
      : clips.find((c) => c.isAudioClip && c.linkedClipId === clip.id);
    return { ...clip, linkedClipId: other?.id };
  });
};

/** Links the given clips, which are one group, to each other. */
const linkGroup = (group: Clip[]): Clip[] => {
  const video = group.find((c) => !c.isAudioClip);
  const firstAudio = group.find((c) => c.isAudioClip);
  return group.map((clip) => ({
    ...clip,
    linkedClipId: clip.isAudioClip ? video?.id : firstAudio?.id,
  }));
};

const cutClip = (clip: Clip, time: number): [Clip, Clip] => {
  const speed = clip.playbackSpeed || 1;
  const sourceLength = (from: number, to: number) =>
    clip.originalDuration ? { originalDuration: (to - from) * speed } : {};
  const first: Clip = {
    ...clip,
    id: newId(clip.isAudioClip),
    name: `${clip.name} (1)`,
    endTime: time,
    ...sourceLength(clip.startTime, time),
    audioEffects: clip.audioEffects?.filter((effect) => effect.type !== "fadeOut"),
  };
  const second: Clip = {
    ...clip,
    id: newId(clip.isAudioClip),
    name: `${clip.name} (2)`,
    startTime: time,
    trimStartTime: (clip.trimStartTime || 0) + (time - clip.startTime) * speed,
    ...sourceLength(time, clip.endTime),
    audioEffects: clip.audioEffects?.filter((effect) => effect.type !== "fadeIn"),
  };
  return [first, second];
};

/** Splits a clip and everything linked to it. Returns the new clips and the second half's id. */
export const splitClipGroup = (clips: Clip[], clip: Clip, time: number) => {
  const before: Clip[] = [];
  const after: Clip[] = [];
  const members = [clip, ...getLinkedClips(clips, clip)];
  for (const member of members) {
    if (member.endTime <= time) before.push(member);
    else if (member.startTime >= time) after.push(member);
    else {
      const [first, second] = cutClip(member, time);
      before.push(first);
      after.push(second);
    }
  }
  const removed = new Set(members.map((member) => member.id));
  return {
    clips: [
      ...clips.filter((c) => !removed.has(c.id)),
      ...linkGroup(before),
      ...linkGroup(after),
    ],
    selectedId: after[0].id,
  };
};

/** Copies a clip and everything linked to it to the first place where all of them fit. */
export const duplicateClipGroup = (clips: Clip[], clip: Clip): Clip[] => {
  const members = [clip, ...getLinkedClips(clips, clip)];
  const sameTrack = (a: Clip, b: Clip) =>
    Boolean(a.isAudioClip) === Boolean(b.isAudioClip) &&
    (a.isAudioClip ? (a.audioTrack || 1) === (b.audioTrack || 1) : a.trackIndex === b.trackIndex);
  const shift = Math.max(
    ...members.map((member) =>
      Math.max(...clips.filter((c) => sameTrack(c, member)).map((c) => c.endTime)) - member.startTime,
    ),
  );
  return linkGroup(
    members.map((member) => ({
      ...member,
      id: newId(member.isAudioClip),
      startTime: member.startTime + shift,
      endTime: member.endTime + shift,
    })),
  );
};

/**
 * Puts a media file on the timeline: its video, plus one audio clip for every audio stream in the
 * file, each on its own audio track. Missing tracks are added.
 */
export const addMediaToTimeline = (
  file: MediaFile,
  startTime: number,
  videoTrack = 0,
  firstAudioTrack?: number,
): Clip[] => {
  const duration = file.duration || 10;
  // Files imported without a probe have unknown streams; expect the usual single one.
  const streams = file.audioCodecs ? file.audioCodecs.length : 1;
  const base = {
    filePath: file.path,
    blobUrl: file.blobUrl,
    name: file.name,
    duration,
    startTime,
    endTime: startTime + duration,
    trimStartTime: 0,
    mimeType: file.mimeType || (file.type === "audio" ? "audio/mpeg" : "video/mp4"),
    _filePath: file._filePath || file.path,
  };
  const store = useAppStore.getState();
  const tracks = store.reserveAudioTracks(streams, firstAudioTrack);
  const group: Clip[] = [];
  if (file.type !== "audio") {
    group.push({ ...base, id: newId(false), trackIndex: videoTrack, isAudioClip: false });
  }
  for (let stream = 0; stream < streams; stream++) {
    const title = file.audioTitles?.[stream] || `Audio ${stream + 1}`;
    group.push({
      ...base,
      id: newId(true),
      name: streams > 1 ? `${title} – ${file.name}` : file.name,
      trackIndex: 0,
      isAudioClip: true,
      audioTrack: tracks[stream],
      audioStream: stream,
      volume: 1.0,
    });
  }
  const linked = linkGroup(group);
  store.batchUpdateClips((clips) => [...clips, ...linked]);
  return linked;
};
