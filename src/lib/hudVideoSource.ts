/**
 * Source video demuxer for the HUD "Tempel ke Video" mode (Fase 2).
 *
 * `mp4box` is loaded lazily so the sticker export never pays for it. The demuxer
 * keeps the MP4 media data on disk (the picked `Blob` is sliced on demand), so a
 * long clip costs sample metadata only — not the whole file in memory.
 *
 * All parsing failures throw `HudVideoSourceError`; the exporter turns that into
 * the `<video>` + seek fallback instead of failing the export.
 */

import type { ISOFile, Movie, Sample } from 'mp4box';

/** Reads at most this many bytes while looking for the `moov` box. */
const PROBE_PARSE_LIMIT_BYTES = 64 * 1024 * 1024;
/** Bytes read per chunk while feeding the parser. */
const PARSE_CHUNK_BYTES = 4 * 1024 * 1024;
/** Samples are read in coalesced windows to keep the slice count low. */
const DEFAULT_READ_BATCH_BYTES = 3 * 1024 * 1024;

export class HudVideoSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HudVideoSourceError';
  }
}

export type HudSampleInfo = {
  number: number;
  offset: number;
  size: number;
  /** Presentation timestamp in track timescale units. */
  cts: number;
  /** Decode timestamp in track timescale units. */
  dts: number;
  duration: number;
  isSync: boolean;
  timescale: number;
};

export type HudDemuxVideoTrack = {
  trackId: number;
  /** WebCodecs codec string, e.g. `avc1.42001f`. */
  codec: string;
  /** `avcC` / `hvcC` record, required by `VideoDecoder`. */
  description?: Uint8Array;
  codedWidth: number;
  codedHeight: number;
  /** Clockwise rotation from the `tkhd` matrix: 0, 90, 180 or 270. */
  rotation: number;
  samples: HudSampleInfo[];
};

export type HudMuxAudioCodec = 'aac' | 'opus';

export type HudDemuxAudioTrack = {
  trackId: number;
  muxCodec: HudMuxAudioCodec;
  /** `mp4a.40.2` style codec string for `AudioDecoderConfig`. */
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
  /** AudioSpecificConfig (AAC) or `dOps` payload (Opus), when present. */
  description?: Uint8Array;
  samples: HudSampleInfo[];
};

export type HudVideoDemuxer = {
  createdAtMs: number | null;
  /** Nominal duration of the video track in seconds. */
  durationSeconds: number;
  video: HudDemuxVideoTrack;
  audio: HudDemuxAudioTrack | null;
  /** Yields the sample payloads in the given decode order, batched on disk. */
  readSamples: (
    trackSamples: HudSampleInfo[],
    options?: { batchBytes?: number },
  ) => AsyncGenerator<{ info: HudSampleInfo; data: Uint8Array }>;
  release: () => void;
};

export type HudVideoProbe = {
  durationSeconds: number;
  width: number;
  height: number;
  /** `mvhd` creation date when the file is a readable MP4, else `lastModified`. */
  timestampMs: number | null;
  hasAudio: boolean | null;
};

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toSeconds(value: number, timescale: number): number {
  const scale = timescale > 0 ? timescale : 1;
  return value / scale;
}

/** Parses the MP4 header (`ftyp` + `moov`), skipping the media payload. */
async function parseMovie(blob: Blob, byteLimit: number, signal?: AbortSignal): Promise<ISOFile> {
  const module = await loadMp4Box();
  const file = module.createFile(false);

  const state: { movie: Movie | null; error: string | null } = { movie: null, error: null };
  file.onReady = (info: Movie) => {
    state.movie = info;
  };
  file.onError = (_module: string, message: string) => {
    state.error = message || 'Gagal membaca metadata video.';
  };

  let offset = 0;
  while (!state.movie && !state.error && offset < blob.size && offset < byteLimit) {
    if (signal?.aborted) throw new HudVideoSourceError('Pembacaan video dibatalkan.');
    const end = Math.min(blob.size, offset + PARSE_CHUNK_BYTES, byteLimit);
    const buffer = await blob.slice(offset, end).arrayBuffer();
    // mp4box reads the absolute file offset from this property.
    (buffer as ArrayBuffer & { fileStart: number }).fileStart = offset;
    file.appendBuffer(buffer as unknown as Parameters<ISOFile['appendBuffer']>[0]);
    offset = end;
    if (!state.movie) await delay(0);
  }

  file.flush();
  if (state.error) throw new HudVideoSourceError(state.error);
  if (!state.movie) {
    throw new HudVideoSourceError('Kotak metadata (moov) video tidak ditemukan.');
  }
  return file;
}

function readBoxDescription(
  module: Mp4BoxModule,
  entry: Record<string, unknown> | undefined,
  type: 'avcC' | 'hvcC' | 'vpcC' | 'av1C' | 'dOps',
): Uint8Array | undefined {
  const box = entry?.[type] as { write?: (stream: unknown) => void } | undefined;
  if (!box || typeof box.write !== 'function') return undefined;

  try {
    const stream = new module.DataStream(undefined, 0, module.Endianness.BIG_ENDIAN);
    box.write(stream);
    const boxHeader = 8;
    const length = Math.max(0, stream.byteLength - boxHeader);
    if (length === 0) return undefined;
    return new Uint8Array(stream.buffer, boxHeader, length).slice();
  } catch {
    return undefined;
  }
}

type Mp4BoxModule = {
  DataStream: new (buffer?: unknown, offset?: number, endianness?: number) => {
    byteLength: number;
    buffer: ArrayBuffer;
  };
  Endianness: { BIG_ENDIAN: number };
};

async function loadMp4Box(): Promise<Mp4BoxModule & typeof import('mp4box')> {
  return (await import('mp4box')) as Mp4BoxModule & typeof import('mp4box');
}

function toSampleInfo(sample: Sample, timescale: number): HudSampleInfo {
  return {
    number: sample.number,
    offset: sample.offset,
    size: sample.size,
    cts: sample.cts,
    dts: sample.dts,
    duration: sample.duration,
    isSync: Boolean(sample.is_sync),
    timescale,
  };
}

function rotationFromMatrix(matrix: ArrayLike<number> | undefined): number {
  if (!matrix || matrix.length < 2) return 0;
  const a = matrix[0] / 65536;
  const b = matrix[1] / 65536;
  if (Math.abs(a) < 0.01 && Math.abs(b) < 0.01) return 0;
  const degrees = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  return ((degrees % 360) + 360) % 360;
}

const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/** 2-byte AAC AudioSpecificConfig (LC, no explicit SBR) for the common cases. */
export function buildAacAudioSpecificConfig(
  sampleRate: number,
  numberOfChannels: number,
): Uint8Array | undefined {
  const rateIndex = AAC_SAMPLE_RATES.indexOf(sampleRate);
  if (rateIndex < 0 || numberOfChannels < 1 || numberOfChannels > 7) return undefined;
  const objectType = 2; // AAC LC
  const byte0 = (objectType << 3) | (rateIndex >> 1);
  const byte1 = ((rateIndex & 0x01) << 7) | (numberOfChannels << 3);
  return new Uint8Array([byte0 & 0xff, byte1 & 0xff]);
}

function readAudioSpecificConfig(entry: Record<string, unknown> | undefined): Uint8Array | undefined {
  const esds = entry?.esds as
    | { esd?: { descs?: Array<{ descs?: Array<{ tag?: number; data?: Uint8Array }> }> } }
    | undefined;
  const decoderConfig = esds?.esd?.descs?.[0];
  const specific = decoderConfig?.descs?.find((descriptor) => descriptor.tag === 0x05);
  if (specific?.data && specific.data.byteLength > 0) return specific.data.slice();
  return undefined;
}

function describeMuxAudio(
  module: Mp4BoxModule,
  track: { codec: string; audio?: { sample_rate: number; channel_count: number } },
  entry: Record<string, unknown> | undefined,
): Omit<HudDemuxAudioTrack, 'trackId' | 'samples'> | null {
  const sampleRate = Math.round(track.audio?.sample_rate ?? 0);
  const numberOfChannels = Math.round(track.audio?.channel_count ?? 0);
  if (sampleRate <= 0 || numberOfChannels <= 0) return null;

  const codec = track.codec ?? '';
  if (codec.startsWith('mp4a.40')) {
    const description = readAudioSpecificConfig(entry);
    const config = description ?? buildAacAudioSpecificConfig(sampleRate, numberOfChannels);
    if (!config) return null;
    return {
      muxCodec: 'aac',
      codec: /^mp4a\.40\.\d+$/.test(codec) ? codec : 'mp4a.40.2',
      sampleRate,
      numberOfChannels,
      description: config,
    };
  }

  if (codec.toLowerCase() === 'opus') {
    return {
      muxCodec: 'opus',
      codec: 'opus',
      sampleRate,
      numberOfChannels,
      description: readBoxDescription(module, entry, 'dOps'),
    };
  }

  return null;
}

/** Opens an MP4 blob for sample extraction; throws `HudVideoSourceError`. */
export async function openHudVideoDemuxer(
  blob: Blob,
  signal?: AbortSignal,
): Promise<HudVideoDemuxer> {
  const module = await loadMp4Box();
  const file = await parseMovie(blob, Number.POSITIVE_INFINITY, signal);
  const info = file.getInfo();
  const videoTrack = info.videoTracks?.[0];
  if (!videoTrack) throw new HudVideoSourceError('Video tidak memiliki track video.');

  const trak = file.getTrackById(videoTrack.id);
  const entries = (trak?.mdia?.minf?.stbl?.stsd?.entries ?? []) as unknown as Array<
      Record<string, unknown>
    >;
  const entry = entries[0];
  const description =
    readBoxDescription(module, entry, 'avcC') ??
    readBoxDescription(module, entry, 'hvcC') ??
    readBoxDescription(module, entry, 'vpcC') ??
    readBoxDescription(module, entry, 'av1C');

  const videoSamples = file
    .getTrackSamplesInfo(videoTrack.id)
    .map((sample) => toSampleInfo(sample, videoTrack.timescale));
  if (videoSamples.length === 0) {
    throw new HudVideoSourceError('Track video tidak memiliki sample yang bisa dibaca.');
  }

  let audio: HudDemuxAudioTrack | null = null;
  const audioTrack = info.audioTracks?.[0];
  if (audioTrack) {
    const audioTrak = file.getTrackById(audioTrack.id);
    const audioEntries = (audioTrak?.mdia?.minf?.stbl?.stsd?.entries ?? []) as unknown as Array<
      Record<string, unknown>
    >;
    const described = describeMuxAudio(module, audioTrack, audioEntries[0]);
    const audioSamples = file
      .getTrackSamplesInfo(audioTrack.id)
      .map((sample) => toSampleInfo(sample, audioTrack.timescale));
    if (described && audioSamples.length > 0) {
      audio = { ...described, trackId: audioTrack.id, samples: audioSamples };
    }
  }

  const createdAt = info.created instanceof Date ? info.created.getTime() : null;
  const durationSeconds = toSeconds(videoTrack.duration, videoTrack.timescale);
  const trackWidth = trak?.tkhd?.width ?? 0;
  const trackHeight = trak?.tkhd?.height ?? 0;

  return {
    createdAtMs: createdAt && Number.isFinite(createdAt) ? createdAt : null,
    durationSeconds,
    video: {
      trackId: videoTrack.id,
      codec: videoTrack.codec,
      description,
      codedWidth: Math.round(videoTrack.video?.width || trackWidth / 65536 || 0),
      codedHeight: Math.round(videoTrack.video?.height || trackHeight / 65536 || 0),
      rotation: rotationFromMatrix(trak?.tkhd?.matrix as ArrayLike<number> | undefined),
      samples: videoSamples,
    },
    audio,
    readSamples: (trackSamples, options) => readSamplePayloads(blob, trackSamples, options),
    release: () => {
      try {
        file.stop();
      } catch {
        // Nothing was started; nothing to stop.
      }
    },
  };
}

async function* readSamplePayloads(
  blob: Blob,
  trackSamples: HudSampleInfo[],
  options?: { batchBytes?: number },
): AsyncGenerator<{ info: HudSampleInfo; data: Uint8Array }> {
  const batchBytes = Math.max(64 * 1024, options?.batchBytes ?? DEFAULT_READ_BATCH_BYTES);

  let index = 0;
  while (index < trackSamples.length) {
    const first = trackSamples[index];
    const windowStart = first.offset;
    let windowEnd = first.offset + first.size;
    let last = index;

    while (last + 1 < trackSamples.length) {
      const next = trackSamples[last + 1];
      const nextEnd = next.offset + next.size;
      if (Math.max(windowEnd, nextEnd) - windowStart > batchBytes) break;
      windowEnd = Math.max(windowEnd, nextEnd);
      last += 1;
    }

    const buffer = new Uint8Array(await blob.slice(windowStart, windowEnd).arrayBuffer());
    for (let cursor = index; cursor <= last; cursor += 1) {
      const sample = trackSamples[cursor];
      const start = sample.offset - windowStart;
      const end = start + sample.size;
      if (start < 0 || end > buffer.byteLength) {
        throw new HudVideoSourceError('Sample video berada di luar rentang file.');
      }
      yield { info: sample, data: buffer.subarray(start, end) };
    }
    index = last + 1;
  }
}

/** Video samples needed to cover `[startSec, endSec]`, starting at a keyframe. */
export function selectVideoSamplesForWindow(
  samples: HudSampleInfo[],
  startSec: number,
  endSec: number,
): HudSampleInfo[] {
  if (samples.length === 0) return [];
  const start = Math.max(0, startSec);
  const end = Math.max(start, endSec);

  let firstIndex = samples.findIndex((sample) => {
    const endOfSample = toSeconds(sample.dts + sample.duration, sample.timescale);
    return endOfSample > start;
  });
  if (firstIndex < 0) return [];

  while (firstIndex > 0 && !samples[firstIndex].isSync) firstIndex -= 1;

  const selected: HudSampleInfo[] = [];
  for (let index = firstIndex; index < samples.length; index += 1) {
    const sample = samples[index];
    selected.push(sample);
    const endOfSample = toSeconds(sample.dts + sample.duration, sample.timescale);
    // A quarter second of look-ahead keeps B-frame references decodable.
    if (endOfSample >= end + 0.25) break;
  }
  return selected;
}

/** Audio samples fully inside `[startSec, endSec]`, rebased to start at 0 µs. */
export function selectAudioSamplesForWindow(
  samples: HudSampleInfo[],
  startSec: number,
  endSec: number,
): Array<{ info: HudSampleInfo; timestampUs: number; durationUs: number }> {
  const start = Math.max(0, startSec);
  const end = Math.max(start, endSec);
  const baseUs = start * 1_000_000;

  const selected: Array<{ info: HudSampleInfo; timestampUs: number; durationUs: number }> = [];
  for (const sample of samples) {
    const sampleStartSec = toSeconds(sample.cts, sample.timescale);
    // Starting inside the trim would play the audio early; skip the partial frame.
    if (sampleStartSec < start) continue;
    if (sampleStartSec >= end) break;
    const timestampUs = Math.max(0, Math.round(sampleStartSec * 1_000_000 - baseUs));
    const durationUs = Math.max(
      1,
      Math.round(toSeconds(sample.duration, sample.timescale) * 1_000_000),
    );
    selected.push({ info: sample, timestampUs, durationUs });
  }
  return selected;
}

/** Best-effort metadata probe used by the sheet before an export starts. */
export async function probeHudVideoFile(file: File): Promise<HudVideoProbe> {
  const element = await probeWithVideoElement(file);
  let createdAtMs: number | null = null;
  let hasAudio: boolean | null = null;

  try {
    const parsed = await parseMovie(file, PROBE_PARSE_LIMIT_BYTES);
    const info = parsed.getInfo();
    if (info.created instanceof Date) {
      const value = info.created.getTime();
      if (Number.isFinite(value) && value > 0) createdAtMs = value;
    }
    hasAudio = (info.audioTracks?.length ?? 0) > 0;
    parsed.stop();
  } catch {
    // Not an MP4 (or the moov sits too far in) — the element already answered.
  }

  return {
    durationSeconds: element.durationSeconds,
    width: element.width,
    height: element.height,
    timestampMs: createdAtMs ?? (Number.isFinite(file.lastModified) ? file.lastModified : null),
    hasAudio,
  };
}

/** Duration and display size through a hidden `<video>` element. */
export async function probeWithVideoElement(
  file: Blob,
): Promise<{ durationSeconds: number; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  const element = document.createElement('video');
  element.preload = 'metadata';
  element.muted = true;
  element.playsInline = true;

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        cleanup();
        reject(new HudVideoSourceError('Video tidak bisa dibaca di perangkat ini.'));
      }, 12_000);
      const cleanup = () => {
        window.clearTimeout(timeout);
        element.removeEventListener('loadedmetadata', onLoaded);
        element.removeEventListener('error', onError);
      };
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new HudVideoSourceError('Format video tidak didukung galeri ini.'));
      };
      element.addEventListener('loadedmetadata', onLoaded);
      element.addEventListener('error', onError);
      element.src = url;
      element.load();
    });

    const durationSeconds = Number.isFinite(element.duration) ? element.duration : 0;
    const width = element.videoWidth || 0;
    const height = element.videoHeight || 0;
    if (durationSeconds <= 0 || width <= 0 || height <= 0) {
      throw new HudVideoSourceError('Durasi atau resolusi video tidak terbaca.');
    }
    return { durationSeconds, width, height };
  } finally {
    element.removeAttribute('src');
    element.load();
    URL.revokeObjectURL(url);
  }
}
