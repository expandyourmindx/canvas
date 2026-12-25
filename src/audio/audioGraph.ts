/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Audio graph pieces shared by live playback and export.
 */

/** Master level while the transport is running. */
export const MASTER_GAIN = 0.8;

export interface ChannelNodes {
  gain: GainNode;
  panner: StereoPannerNode | null;
}

/** Channel strip: gain -> panner -> destination, set to the channel's volume (0-100) and pan (-50..50). */
export function createChannelNodes(
  context: BaseAudioContext,
  volume: number,
  pan: number,
  destination: AudioNode
): ChannelNodes {
  const gain = context.createGain();
  gain.gain.value = volume / 100;
  const panner = context.createStereoPanner ? context.createStereoPanner() : null;
  if (panner) {
    panner.pan.value = pan / 50;
    gain.connect(panner);
    panner.connect(destination);
  } else {
    gain.connect(destination);
  }
  return { gain, panner };
}

/** Final limiter that sits just before the output. */
export function createMasterLimiter(context: BaseAudioContext): DynamicsCompressorNode {
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = -1.0;  // kicks in just below 0dBFS
  limiter.knee.value = 0.0;        // hard knee
  limiter.ratio.value = 20.0;      // brick wall
  limiter.attack.value = 0.001;    // 1ms attack
  limiter.release.value = 0.1;     // 100ms release
  return limiter;
}

/** Instantiates a WAM plugin and returns it with its input and output nodes. */
export async function createWamInstance(
  url: string,
  groupId: string,
  context: BaseAudioContext
): Promise<{ instance: any; input: AudioNode; output: AudioNode }> {
  const { default: WAMClass } = await import(/* @vite-ignore */ url);
  if (!WAMClass || typeof WAMClass.createInstance !== "function") {
    throw new Error(`Invalid WAM module at ${url}`);
  }
  const instance = await WAMClass.createInstance(groupId, context);
  if (!instance) throw new Error(`WAM createInstance returned null for ${url}`);
  const audioNode = instance.audioNode ?? (await instance.createAudioNode());
  if (!audioNode) throw new Error(`WAM at ${url} has no audio node`);
  return { instance, input: audioNode, output: audioNode._output ?? audioNode };
}

/** Copies plugin settings. State lives on the instance or, for standard WAM2 plugins, on its audio node. */
export async function copyWamState(from: any, to: any): Promise<void> {
  const source = [from, from.audioNode].find((o) => typeof o?.getState === "function");
  const target = [to, to.audioNode].find((o) => typeof o?.setState === "function");
  const state = await source?.getState();
  if (state && target) await target.setState(state);
}

/** Schedules a note on a WAM instrument at an absolute context time. */
export function scheduleWamNote(
  instance: any,
  time: number,
  durationSeconds: number,
  pitch: number,
  velocity: number
): void {
  const midiVelocity = Math.round(velocity * 127);
  if (typeof instance.scheduleNote === "function") {
    // Obsidian V1 custom API
    instance.scheduleNote(time, pitch, midiVelocity);
    instance.scheduleNoteOff(time + durationSeconds, pitch);
    return;
  }
  // Standard WAM2: scheduleEvents lives on the audio node, not the instance
  const audioNode = instance._audioNode ?? instance.audioNode;
  if (typeof audioNode?.scheduleEvents === "function") {
    audioNode.scheduleEvents({
      type: "wam-midi",
      time,
      data: { bytes: new Uint8Array([0x90, pitch, midiVelocity]) },
    });
    audioNode.scheduleEvents({
      type: "wam-midi",
      time: time + durationSeconds,
      data: { bytes: new Uint8Array([0x80, pitch, 0]) },
    });
  }
}
