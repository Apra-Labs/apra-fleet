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
 *
 * Which of those the cloud offers comes from its channel advertisement, read
 * from the authenticated heartbeat reply (readChannelAdvert): the `channels`
 * object, else the reply's top-level wsUrl/pingIntervalSec, else nothing
 * (the heartbeat alone). Local config can only remove a kind the cloud
 * offers, never add one. The websocket URL is taken only from that
 * authenticated reply.
 */
import type { DeviceCredentials } from './cloud-device.js';
import { logSafe } from './cloud-http.js';

/** Takes the markers of one frame or reply; a marker it did not carry is undefined or left out. */
export type HintListener = (changeSeq: unknown, beadsSeq?: unknown, ordersSeq?: unknown) => void;

/** Hands the markers on without trailing ones that are not there. */
export function deliverHint(to: HintListener, changeSeq: unknown, beadsSeq: unknown, ordersSeq: unknown): void {
  if (ordersSeq !== undefined) to(changeSeq, beadsSeq, ordersSeq);
  else if (beadsSeq !== undefined) to(changeSeq, beadsSeq);
  else to(changeSeq);
}

export interface ChannelHealth {
  name: string;
  state: 'idle' | 'connecting' | 'connected' | 'refused' | 'stopped';
  /** Epoch ms of the last hint delivered, or null. */
  lastHintAt: number | null;
}

export interface ChangeChannel {
  /** Short name; also the source label in log lines (for example "pong", "heartbeat"). */
  readonly name: string;
  /** The advertised kind this channel implements ("ws", "heartbeat", ...). */
  readonly kind: string;
  /**
   * The cloud's offer for this kind (null: not offered). A channel runs only
   * while offered; the ws channel connects to offer.url. Absent: the channel
   * runs whatever the advertisement says.
   */
  configure?(offer: ChannelOffer | null): void;
  start(): void;
  stop(): void;
  /**
   * The one consumer of this channel's hints: a raw changeSeq, and the raw
   * beadsSeq and ordersSeq when the frame or reply carried one (their readers
   * validate them). Both are separate markers: neither moves the manifest pull.
   */
  onHint(cb: HintListener): void;
  /** The ping period a frame of this channel carried (raw, only when there is one). */
  onPace?(cb: (pingIntervalSec: unknown) => void): void;
  /** The device credential changed or was refused: re-check now (a channel bound to a credential reconnects or closes). */
  refresh?(): void;
  /** A new keep-alive period (used from the next tick on). True when the channel uses it (it is offered). */
  setPingIntervalMs?(ms: number): boolean;
  health(): ChannelHealth;
}

/**
 * What a channel may ask of the sync. The refusal state is the sync's: a
 * channel reports a refused credential and asks whether one is refused.
 */
export interface ChannelGate {
  creds(): DeviceCredentials | null;
  isRefused(credential: string): boolean;
  /** The channel was refused with this credential (401): the sync asks the cloud itself what that means. */
  refuse(c: DeviceCredentials, status: number): void;
  /** A channel now runs with a new credential: the sync pulls with it at once. */
  credentialChanged(): void;
  /** The cloud opened the channel, so it accepts this credential. */
  accepted?(credential: string): void;
}

export type ChangeChannelName = 'ws' | 'heartbeat';

/** One advertised channel: a kind, with the URL for a socket kind. */
export interface ChannelOffer { kind: string; url?: string }

/** What the cloud offers, read from one authenticated heartbeat reply. */
export interface ChannelAdvert {
  /** Where it came from: the channels object, the top-level fields, or nothing (an older cloud). */
  source: 'channels' | 'top-level' | 'none';
  /** The advertisement revision (channels only). */
  rev: number | null;
  /** Hint channels in the cloud's order; the heartbeat is always offered. */
  hint: ChannelOffer[];
  /** The raw ping period (resolvePingIntervalMs validates it). */
  pingIntervalSec: unknown;
}

const isWsUrl = (u: unknown): u is string => typeof u === 'string' && /^wss?:\/\//.test(u) && u.length <= 2048;

/**
 * The cloud's offer from a heartbeat reply. Preference: a readable
 * `channels` object ({v:1, rev, pingIntervalSec, hint:[...], msg:[...]}),
 * then the top-level wsUrl and pingIntervalSec, then the heartbeat alone.
 * Entries of an unknown kind and ws entries without a usable URL are skipped.
 */
export function readChannelAdvert(reply: { channels?: unknown; wsUrl?: unknown; pingIntervalSec?: unknown } | null | undefined): ChannelAdvert {
  const ch = reply?.channels;
  if (ch && typeof ch === 'object' && !Array.isArray(ch)) {
    const o = ch as { v?: unknown; rev?: unknown; pingIntervalSec?: unknown; hint?: unknown };
    if (o.v === 1 && typeof o.rev === 'number' && Number.isFinite(o.rev) && Array.isArray(o.hint)) {
      const hint: ChannelOffer[] = [];
      for (const e of o.hint.slice(0, 16)) {
        if (!e || typeof e !== 'object') continue;
        const x = e as { kind?: unknown; url?: unknown };
        if (x.kind === 'ws' && isWsUrl(x.url)) hint.push({ kind: 'ws', url: x.url });
        else if (x.kind === 'heartbeat') hint.push({ kind: 'heartbeat' });
      }
      // The heartbeat is the floor: it carries this advertisement, so it is always there.
      if (!hint.some((e) => e.kind === 'heartbeat')) hint.push({ kind: 'heartbeat' });
      return { source: 'channels', rev: o.rev, hint, pingIntervalSec: o.pingIntervalSec };
    }
  }
  if (reply && (reply.wsUrl !== undefined || reply.pingIntervalSec !== undefined)) {
    const hint: ChannelOffer[] = isWsUrl(reply.wsUrl) ? [{ kind: 'ws', url: reply.wsUrl }, { kind: 'heartbeat' }] : [{ kind: 'heartbeat' }];
    return { source: 'top-level', rev: null, hint, pingIntervalSec: reply.pingIntervalSec };
  }
  return { source: 'none', rev: null, hint: [{ kind: 'heartbeat' }], pingIntervalSec: undefined };
}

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
export function createHeartbeatChannel(now: () => number = Date.now): { channel: ChangeChannel; feed: HintListener } {
  let cb: HintListener | null = null;
  let started = false;
  let stopped = false;
  let lastHintAt: number | null = null;
  let offered = true;
  const channel: ChangeChannel = {
    name: 'heartbeat',
    kind: 'heartbeat',
    configure: (offer) => { offered = offer !== null; },
    start: () => { if (!stopped) started = true; },
    stop: () => { started = false; stopped = true; },
    onHint: (f) => { cb = f; },
    health: () => ({ name: 'heartbeat', state: stopped ? 'stopped' : started ? 'connected' : 'idle', lastHintAt }),
  };
  return {
    channel,
    feed: (changeSeq, beadsSeq?, ordersSeq?) => {
      if (!started || !offered || !cb) return;
      lastHintAt = now();
      deliverHint(cb, changeSeq, beadsSeq, ordersSeq);
    },
  };
}
