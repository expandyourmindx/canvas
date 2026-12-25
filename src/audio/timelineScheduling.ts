/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { CanvasClip, DAWEvent, LaneState } from "../types";

/**
 * One window of the timeline to turn into sample and note triggers.
 * Used by both live playback (small lookahead windows) and export (the whole range at once),
 * so the two always agree on what plays and when.
 */
export interface TimelineSegment {
  mode: "pattern" | "song";
  bpm: number;
  startSeconds: number;
  endSeconds: number;
  /**
   * Set only when this segment begins playback: the position playback starts from.
   * Clips and notes already in progress at that point are started part-way through.
   */
  playbackStartSeconds: number | null;
  /** Converts a timeline position in seconds to audio context time. */
  toContextTime: (timelineSeconds: number) => number;

  events: DAWEvent[];
  canvasClips: CanvasClip[];
  patterns: Record<string, DAWEvent[]>;
  laneStates: Record<number, LaneState>;
  /** IDs already triggered; prevents doubles when a loop wraps within one tick. */
  scheduledIds?: Set<string>;

  triggerSample: (event: DAWEvent, contextTime: number, offsetSeconds: number) => void;
  triggerCanvasSample: (clip: CanvasClip, contextTime: number, offsetSeconds: number) => void;
  triggerNote: (event: DAWEvent, contextTime: number) => void;
}

/** Loop length of a pattern: its content rounded up to whole bars, at least one bar. */
export function getPatternLengthBeats(events: DAWEvent[]): number {
  const maxBeat = events.reduce((max, e) => Math.max(max, e.time + e.duration), 4);
  return Math.ceil(maxBeat / 4) * 4;
}

export function scheduleTimelineSegment(segment: TimelineSegment): void {
  const { bpm, startSeconds, endSeconds, playbackStartSeconds, toContextTime, scheduledIds } = segment;
  const beatsToSeconds = (beats: number) => (beats / bpm) * 60;
  const secondsToBeats = (seconds: number) => (seconds / 60) * bpm;
  const startBeats = secondsToBeats(startSeconds);
  const endBeats = secondsToBeats(endSeconds);

  // Returns the context time and the offset into the item, or null if it does not start here.
  const place = (itemBeat: number, itemEndSeconds: number): { time: number; offset: number } | null => {
    const itemSeconds = beatsToSeconds(itemBeat);
    if (itemBeat >= startBeats && itemBeat < endBeats) {
      return { time: toContextTime(itemSeconds), offset: 0 };
    }
    if (playbackStartSeconds !== null && itemSeconds < startSeconds && itemEndSeconds > startSeconds) {
      return { time: toContextTime(playbackStartSeconds), offset: playbackStartSeconds - itemSeconds };
    }
    return null;
  };

  const alreadyScheduled = (key: string): boolean => {
    if (!scheduledIds) return false;
    if (scheduledIds.has(key)) return true;
    scheduledIds.add(key);
    return false;
  };

  if (segment.mode === "pattern") {
    for (const event of segment.events) {
      const placed = place(event.time, beatsToSeconds(event.time) + beatsToSeconds(event.duration));
      if (!placed) continue;
      if (alreadyScheduled(`${event.channelId ?? "default"}-${event.time}-${event.pitch ?? event.id}`)) continue;

      if (event.sampleId) {
        segment.triggerSample(event, placed.time, placed.offset);
      } else if (event.pitch !== undefined && placed.offset === 0) {
        segment.triggerNote(event, placed.time);
      }
    }
    return;
  }

  const anySoloed = Object.values(segment.laneStates).some((state) => state.isSoloed === true);
  for (const clip of segment.canvasClips) {
    const laneState = segment.laneStates[clip.laneIndex];
    if (anySoloed ? !laneState?.isSoloed : laneState?.isMuted) continue;

    if (clip.type === "sample") {
      const placed = place(clip.startBeat, beatsToSeconds(clip.startBeat) + beatsToSeconds(clip.duration));
      if (!placed) continue;
      if (alreadyScheduled(`clip-sample-${clip.id}`)) continue;
      segment.triggerCanvasSample(clip, placed.time, beatsToSeconds(clip.cropStart || 0) + placed.offset);
    } else if (clip.type === "pattern") {
      const cropStart = clip.cropStart || 0;
      for (const note of segment.patterns[clip.referenceId] ?? []) {
        // Respect visual crop bounds
        const visibleTime = note.time - cropStart;
        if (visibleTime < 0 || visibleTime >= clip.duration) continue;
        const remainingDuration = Math.min(note.duration, clip.duration - visibleTime);
        if (remainingDuration <= 0) continue;

        const noteBeat = clip.startBeat + visibleTime;
        const placed = place(noteBeat, beatsToSeconds(noteBeat) + beatsToSeconds(remainingDuration));
        if (!placed) continue;
        if (alreadyScheduled(`clip-pattern-${clip.id}-${note.id || note.time + "-" + note.pitch}`)) continue;

        const durationBeats = remainingDuration - secondsToBeats(placed.offset);
        if (durationBeats <= 0) continue;

        if (note.sampleId) {
          segment.triggerSample(note, placed.time, placed.offset);
        } else if (note.pitch !== undefined) {
          segment.triggerNote(
            {
              id: `song-mode-note-${note.id || Date.now()}`,
              time: noteBeat,
              duration: durationBeats,
              pitch: note.pitch,
              velocity: note.velocity !== undefined ? note.velocity : 0.8,
              channelId: note.channelId || "obsidian_default",
            },
            placed.time
          );
        }
      }
    }
  }
}
