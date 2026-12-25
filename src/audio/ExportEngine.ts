/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AudioEngine } from "./AudioEngine";
import { DAWEvent } from "../types";
import { MixerManager } from "./MixerManager";
import {
  MASTER_GAIN,
  ChannelNodes,
  copyWamState,
  createChannelNodes,
  createMasterLimiter,
  createWamInstance,
  scheduleWamNote,
} from "./audioGraph";
import { getPatternLengthBeats, scheduleTimelineSegment } from "./timelineScheduling";

export interface ExportSettings {
  format: "wav" | "mp3";
  range: "full" | "loop";
  normalize: boolean;
  renderTail: boolean;
}

const SAMPLE_RATE = 44100;
const TAIL_SECONDS = 2.0;
// Silence rendered first and then trimmed, so mixer and effect parameters have settled by the first beat.
const PRE_ROLL_SECONDS = 0.25;
// DynamicsCompressorNode delays its signal by a fixed 6ms look-ahead. Trimmed so exports start on the beat.
const LIMITER_LATENCY_SECONDS = 0.006;
const LOOP_END_FADE_SECONDS = 0.01;
const PATTERN_EXPORT_MIN_BEATS = 32;

/**
 * Offline exporter. Rebuilds the live signal path in an OfflineAudioContext using the same
 * mixer, sampler and scheduling code as playback, so exports match what is heard.
 */
export class ExportEngine {
  public static async renderAudio(engine: AudioEngine, settings: ExportSettings): Promise<AudioBuffer> {
    // Stretching can change clip lengths, so it must finish before anything is measured.
    await Promise.all(
      engine.getCanvasClips().map((clip) => {
        engine.samplerEngine.ensureClipStretched(clip);
        return engine.awaitStretchJob(clip.id);
      })
    );

    const bpm = engine.getBpm();
    const beatsToSeconds = (beats: number) => (beats / bpm) * 60;
    const canvasClips = engine.getCanvasClips();
    const events = engine.getPatterns()[engine.getActivePatternId()] ?? [];
    const patternLength = getPatternLengthBeats(events);

    let startBeat = 0;
    let endBeat: number;
    if (settings.range === "loop") {
      ({ loopStart: startBeat, loopEnd: endBeat } = engine.getLoopSettings());
      if (endBeat <= startBeat) throw new Error("The loop range is empty.");
    } else if (canvasClips.length > 0) {
      endBeat = Math.max(...canvasClips.map((c) => c.startBeat + c.duration));
    } else {
      // No arrangement: repeat the active pattern a whole number of times
      endBeat = Math.ceil(PATTERN_EXPORT_MIN_BEATS / patternLength) * patternLength;
    }

    const startSeconds = beatsToSeconds(startBeat);
    const endSeconds = beatsToSeconds(endBeat);
    const durationSeconds = endSeconds - startSeconds + (settings.renderTail ? TAIL_SECONDS : 0);
    const trimFrames = Math.round((PRE_ROLL_SECONDS + LIMITER_LATENCY_SECONDS) * SAMPLE_RATE);
    const outputFrames = Math.ceil(durationSeconds * SAMPLE_RATE);

    const offlineCtx = new OfflineAudioContext(2, trimFrames + outputFrames, SAMPLE_RATE);
    // The live classes are typed for AudioContext but only use features shared with OfflineAudioContext.
    const context = offlineCtx as unknown as AudioContext;
    const toContextTime = (seconds: number) => PRE_ROLL_SECONDS + seconds - startSeconds;

    // Master section and mixer
    const masterGain = context.createGain();
    masterGain.gain.value = MASTER_GAIN;
    masterGain.connect(createMasterLimiter(context)).connect(context.destination);
    const mixer = new MixerManager(context, masterGain);
    mixer.restoreMixerInserts(engine.getMixerInserts());

    // Channel strips. Loop playback cuts voices at the loop end, so a loop export does the same
    // (before the mixer, so effect tails still ring out).
    const channelNodes = new Map<string, ChannelNodes>();
    const getChannelNodes = (channelId: string): ChannelNodes => {
      let nodes = channelNodes.get(channelId);
      if (!nodes) {
        const gate = context.createGain();
        gate.connect(mixer.getOrCreateMixerInsert(engine.getChannelMixerTarget(channelId)).inputNode!);
        if (settings.range === "loop") {
          const loopEndTime = toContextTime(endSeconds);
          gate.gain.setValueAtTime(1, loopEndTime);
          gate.gain.linearRampToValueAtTime(0, loopEndTime + LOOP_END_FADE_SECONDS);
        }
        nodes = createChannelNodes(
          context,
          engine.getChannelVolume(channelId),
          engine.getChannelPan(channelId),
          gate
        );
        channelNodes.set(channelId, nodes);
      }
      return nodes;
    };

    const sampler = engine.samplerEngine.cloneForContext(context, masterGain, {
      getChannelNodes,
      getMixerInsertGainNode: (index) => mixer.getOrCreateMixerInsert(index).inputNode!,
      getChannelVolume: (channelId) => engine.getChannelVolume(channelId),
      getChannelPan: (channelId) => engine.getChannelPan(channelId),
      getChannelMixerTarget: (channelId) => engine.getChannelMixerTarget(channelId),
      beatsToSeconds,
      getBPM: () => bpm,
    });

    const wamInstruments = await this.loadPlugins(engine, context, mixer, getChannelNodes);

    const segment = {
      bpm,
      events,
      canvasClips,
      patterns: engine.getPatterns(),
      laneStates: engine.getLaneStates(),
      triggerSample: sampler.triggerSample.bind(sampler),
      triggerCanvasSample: sampler.triggerCanvasSample.bind(sampler),
      triggerNote: (event: DAWEvent, time: number) => {
        const instance = event.channelId ? wamInstruments.get(event.channelId) : undefined;
        if (instance && event.pitch !== undefined) {
          scheduleWamNote(instance, time, beatsToSeconds(event.duration), event.pitch, event.velocity ?? 0.8);
        }
      },
    };

    if (canvasClips.length > 0) {
      scheduleTimelineSegment({
        ...segment,
        mode: "song",
        startSeconds,
        endSeconds,
        playbackStartSeconds: startSeconds,
        toContextTime,
      });
    } else {
      const firstRepeat = Math.floor(startBeat / patternLength);
      for (let repeat = firstRepeat; repeat * patternLength < endBeat; repeat++) {
        const repeatBeat = repeat * patternLength;
        const from = beatsToSeconds(Math.max(0, startBeat - repeatBeat));
        scheduleTimelineSegment({
          ...segment,
          mode: "pattern",
          startSeconds: from,
          endSeconds: beatsToSeconds(Math.min(patternLength, endBeat - repeatBeat)),
          playbackStartSeconds: repeat === firstRepeat ? from : null,
          toContextTime: (seconds) => toContextTime(beatsToSeconds(repeatBeat) + seconds),
        });
      }
    }

    const hasPlugins = engine.getWAMChannels().length > 0 || engine.getWAMEffects().length > 0;
    const rendered = hasPlugins
      ? await this.renderWithPlugins(offlineCtx)
      : await offlineCtx.startRendering();

    const output = new AudioBuffer({ numberOfChannels: 2, length: outputFrames, sampleRate: SAMPLE_RATE });
    for (let c = 0; c < 2; c++) {
      output.copyToChannel(rendered.getChannelData(c).subarray(trimFrames), c);
    }
    if (settings.normalize) this.normalize(output);
    return output;
  }

  /**
   * Recreates the live plugins in the offline context with their current settings.
   * Throws if one cannot be loaded: a file that is silently missing a plugin is worse than an error.
   */
  private static async loadPlugins(
    engine: AudioEngine,
    context: AudioContext,
    mixer: MixerManager,
    getChannelNodes: (channelId: string) => ChannelNodes
  ): Promise<Map<string, any>> {
    const instruments = new Map<string, any>();
    const liveInstruments = engine.getWAMChannels();
    const liveEffects = engine.getWAMEffects();
    if (liveInstruments.length === 0 && liveEffects.length === 0) return instruments;

    const { initializeWamHost } = await import("@webaudiomodules/sdk");
    const [groupId] = await initializeWamHost(context);

    const load = async (url: string, liveInstance: any) => {
      try {
        const plugin = await createWamInstance(url, groupId, context);
        await copyWamState(liveInstance, plugin.instance);
        return plugin;
      } catch (err) {
        console.error(`[ExportEngine] Plugin failed to load: ${url}`, err);
        throw new Error(`Could not load the plugin at ${url} for export.`);
      }
    };

    for (const { channelId, url } of liveInstruments) {
      const { instance, output } = await load(url, engine.getWAMInstance(channelId));
      output.connect(getChannelNodes(channelId).gain);
      instruments.set(channelId, instance);
    }
    for (const { insertIndex, slotIndex, name, url, instance } of liveEffects) {
      const { input, output } = await load(url, instance);
      mixer.setWAMFxInstance(insertIndex, slotIndex, { input, output, disconnect: () => output.disconnect() }, name, url);
    }
    return instruments;
  }

  /**
   * Notes and settings reach plugins as messages to the audio thread. An offline render runs faster than
   * real time and does not wait for them, so notes would be lost or stuck. Rendering is paused at time
   * zero until the audio thread has worked through everything sent so far.
   */
  private static async renderWithPlugins(offlineCtx: OfflineAudioContext): Promise<AudioBuffer> {
    const moduleUrl = URL.createObjectURL(new Blob([
      `registerProcessor("export-barrier", class extends AudioWorkletProcessor {
        constructor() { super(); this.port.onmessage = () => this.port.postMessage(0); }
        process() { return false; }
      });`,
    ], { type: "text/javascript" }));
    try {
      await offlineCtx.audioWorklet.addModule(moduleUrl);
    } finally {
      URL.revokeObjectURL(moduleUrl);
    }
    const barrier = new AudioWorkletNode(offlineCtx, "export-barrier");
    const messagesDelivered = () =>
      new Promise<void>((resolve) => {
        const timeout = setTimeout(resolve, 2000); // never hang the export
        barrier.port.onmessage = () => {
          clearTimeout(timeout);
          resolve();
        };
        barrier.port.postMessage(0);
      });

    // Not every browser can pause an offline render; waiting before it starts is the next best thing.
    if (typeof offlineCtx.suspend !== "function") {
      await messagesDelivered();
      return offlineCtx.startRendering();
    }
    const paused = offlineCtx.suspend(0);
    const rendering = offlineCtx.startRendering();
    await paused;
    await messagesDelivered();
    await offlineCtx.resume();
    return rendering;
  }

  /** Scales the buffer so its loudest sample sits at 0dBFS. Silence is left alone. */
  private static normalize(buffer: AudioBuffer): void {
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
    let peak = 0;
    for (const data of channels) {
      for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
    }
    if (peak < 1e-5) return;
    for (const data of channels) {
      for (let i = 0; i < data.length; i++) data[i] /= peak;
    }
  }

  /**
   * Helper that encodes rendered floating-point dual-channel PCM AudioBuffer
   * into a fully-compliant 16-bit stereo PCM WAV ArrayBuffer.
   */
  public static bufferToWav(buffer: AudioBuffer): ArrayBuffer {
    const numOfChan = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const format = 1; // PCM
    const bitDepth = 16;
    
    let result;
    if (numOfChan === 2) {
      result = this.interleave(buffer.getChannelData(0), buffer.getChannelData(1));
    } else {
      result = buffer.getChannelData(0);
    }
    
    const bufferLength = result.length * 2; // 2 bytes per sample
    const arrayBuffer = new ArrayBuffer(44 + bufferLength);
    const view = new DataView(arrayBuffer);
    
    this.writeString(view, 0, "RIFF");
    view.setUint32(4, 36 + bufferLength, true);
    this.writeString(view, 8, "WAVE");
    this.writeString(view, 12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, format, true);
    view.setUint16(22, numOfChan, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numOfChan * (bitDepth / 8), true);
    view.setUint16(32, numOfChan * (bitDepth / 8), true);
    view.setUint16(34, bitDepth, true);
    this.writeString(view, 36, "data");
    view.setUint32(40, bufferLength, true);
    
    let offset = 44;
    for (let i = 0; i < result.length; i++, offset += 2) {
      const s = Math.max(-1, Math.min(1, result[i]));
      const val = s < 0 ? s * 0x8000 : s * 0x7FFF;
      view.setInt16(offset, val, true);
    }
    
    return arrayBuffer;
  }

  private static interleave(inputL: Float32Array, inputR: Float32Array): Float32Array {
    const length = inputL.length + inputR.length;
    const result = new Float32Array(length);
    
    let index = 0;
    let inputIndex = 0;
    
    while (index < length) {
      result[index++] = inputL[inputIndex];
      result[index++] = inputR[inputIndex];
      inputIndex++;
    }
    return result;
  }

  private static writeString(view: DataView, offset: number, string: string) {
    for (let i = 0; i < string.length; i++) {
      view.setUint8(offset + i, string.charCodeAt(i));
    }
  }
}
