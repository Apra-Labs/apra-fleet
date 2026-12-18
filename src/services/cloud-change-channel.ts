/**
 * Cloud -> device change channels: how a device learns its changeSeq moved.
 *
 * A channel only delivers hints (a changeSeq read from the cloud). What to do
 * with a hint (cloud-change-tracker.ts rules 1-7) and the pull itself
 * (cloud-secret-sync.ts, with the manifest's own changeSeq) know nothing
 * about the transport, so a channel can be swapped or added (for example a
 * message broker) without touching them.
 *
 * Built-in channels, chosen by cloud.changeChannel in config.json:
 *  - "ws": the websocket ping/pong (cloud-change-channel-ws.ts).
 *  - "heartbeat": the changeSeq in the HTTP heartbeat reply (createHeartbeatChannel).
 *  - "both" (the default): the two together.
 * Any other value is logged and the default is used.
 */
import type { DeviceCredentials } from './cloud-device.js';
import { logSafe } from './cloud-http.js';

export interface ChannelHealth {
  name: string;
  state: 'idle' | 'connecting' | 'connected' | 'refused' | 'stopped';
  /** Epoch ms of the last hint delivered, or null. */
  lastHintAt: number | null;
}

export interface ChangeChannel {
  /** Short name; also the source label in log lines (for example "pong", "heartbeat"). */
  readonly name: string;
  start(): void;
  stop(): void;
  /** The one consumer of this channel's hints (a raw changeSeq; the sync validates it). */
  onHint(cb: (changeSeq: unknown) => void): void;
  /** The device credential changed or was refused: re-check now (a channel bound to a credential reconnects or closes). */
  refresh?(): void;
  /** A new keep-alive period (a channel that polls or pings uses it from its next tick on). */
  setPingIntervalMs?(ms: number): void;
  health(): ChannelHealth;
}

/**
 * What a channel may ask of the sync. The refusal state is the sync's: a
 * channel reports a refused credential and asks whether one is refused.
 */
export interface ChannelGate {
  creds(): DeviceCredentials | null;
  isRefused(credential: string): boolean;
  /** The cloud refused this credential (401/403): the sync drops what it holds and tells every channel. */
  refuse(c: DeviceCredentials, status: number): void;
  /** A channel now runs with a new credential: the sync pulls with it at once. */
  credentialChanged(): void;
}

export type ChangeChannelName = 'ws' | 'heartbeat';

const DEFAULT_CHANNELS: ChangeChannelName[] = ['ws', 'heartbeat'];

/**
 * cloud.changeChannel -> the channels to run. Absent: the default (both).
 * "ws", "heartbeat" or "both". Anything else is logged loudly and the
 * default is used, so a typo never leaves a device without change detection.
 */
export function resolveChangeChannels(raw: unknown, log: (msg: string) => void): ChangeChannelName[] {
  if (raw === undefined) return [...DEFAULT_CHANNELS];
  if (raw === 'ws') return ['ws'];
  if (raw === 'heartbeat') return ['heartbeat'];
  if (raw === 'both') return [...DEFAULT_CHANNELS];
  const shown = typeof raw === 'string' ? `"${logSafe(raw)}"` : typeof raw;
  log(`cloud secret sync: config cloud.changeChannel ${shown} is not "ws", "heartbeat" or "both"; using both`);
  return [...DEFAULT_CHANNELS];
}

/**
 * The heartbeat channel. The heartbeat loop itself (cloud-device.ts) runs on
 * every joined device whatever this says, to keep it Connected; this channel
 * only passes the reply's changeSeq on while it is started. `feed` is what
 * the heartbeat calls.
 */
export function createHeartbeatChannel(now: () => number = Date.now): { channel: ChangeChannel; feed(changeSeq: unknown): void } {
  let cb: ((changeSeq: unknown) => void) | null = null;
  let started = false;
  let stopped = false;
  let lastHintAt: number | null = null;
  const channel: ChangeChannel = {
    name: 'heartbeat',
    start: () => { if (!stopped) started = true; },
    stop: () => { started = false; stopped = true; },
    onHint: (f) => { cb = f; },
    health: () => ({ name: 'heartbeat', state: stopped ? 'stopped' : started ? 'connected' : 'idle', lastHintAt }),
  };
  return {
    channel,
    feed: (changeSeq) => {
      if (!started || !cb) return;
      lastHintAt = now();
      cb(changeSeq);
    },
  };
}
