// Microsoft Edge "Read Aloud": the online voices the Edge browser reads pages with.
//
// Written for FolioReader. What goes over the wire (the endpoint, the trusted client token, the
// headers and the `Sec-MS-GEC` token Edge computes) has to match what the Edge browser sends, so
// those values follow the service, not any particular client. rany2/edge-tts documents the same
// protocol and is the place to look when Microsoft changes it (new Chromium version, endpoint or
// token algorithm).
//
// Transports: the Tauri WebSocket plugin, which can send the `Origin`, `User-Agent` and `Cookie`
// headers the service checks, and — only for the browser preview (`npm run dev`) — the WebView's
// own WebSocket, which cannot and is usually refused.

import { isTauri } from '@tauri-apps/api/core';
import { EDGE_VOICE_ROWS, type EdgeVoiceRow } from './edgeVoices';

const SERVICE_URL = 'wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
/** The Edge release whose requests we reproduce; Microsoft rejects versions it considers stale. */
const EDGE_VERSION = '143.0.3650.75';
const EDGE_MAJOR = EDGE_VERSION.slice(0, EDGE_VERSION.indexOf('.'));
const OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
/** Frames arrive steadily once a request is sent: this long without one means a dead socket. */
const IDLE_TIMEOUT_MS = 30_000;
const CACHE_SIZE = 200;

// ---------------------------------------------------------------------------------------------
// Voices

/** An Edge voice, e.g. `{ id: 'ru-RU-SvetlanaNeural', name: 'Svetlana', lang: 'ru-RU' }`. */
export interface EdgeVoice {
  id: string;
  name: string;
  /** Locale of the voice (BCP 47) */
  lang: string;
  variant?: 'multilingual' | 'expressive';
  gender?: 'female' | 'male';
}

const VARIANT_SUFFIXES = { Multilingual: 'multilingual', Expressive: 'expressive' } as const;

const voiceFromRow = ([locale, id, gender]: EdgeVoiceRow): EdgeVoice => {
  // "en-US-AvaMultilingualNeural" → "AvaMultilingual" → name "Ava", variant "multilingual"
  let name = id.slice(locale.length + 1).replace(/Neural$/, '');
  const voice: EdgeVoice = { id, name, lang: locale };
  for (const [suffix, variant] of Object.entries(VARIANT_SUFFIXES)) {
    if (name.length > suffix.length && name.endsWith(suffix)) {
      name = name.slice(0, -suffix.length);
      voice.variant = variant;
    }
  }
  voice.name = name;
  if (gender === 'F') voice.gender = 'female';
  if (gender === 'M') voice.gender = 'male';
  return voice;
};

/** Every Edge voice (`edgeVoices.ts`, generated from Microsoft's list). */
export const EDGE_VOICES: readonly EdgeVoice[] = EDGE_VOICE_ROWS.map(voiceFromRow);

/** Voices whose locale belongs to the language `lang` (`ru`, `en`, …). */
export const edgeVoicesFor = (lang: string): EdgeVoice[] =>
  EDGE_VOICES.filter((voice) => voice.lang === lang || voice.lang.startsWith(`${lang}-`));

// ---------------------------------------------------------------------------------------------
// Sec-MS-GEC (version 2)
//
// Edge proves it is Edge with a token derived from the current Windows file time, rounded down
// to five minutes: `<checksum>-<sha256>` over a fixed notice, the time and the client token, both
// parts upper-case hex. The checksum is two 64-bit multiply-rotate chains over the same input,
// keyed by the hash and xored together.

const GEC_NOTICE = 'Copyright (C) Microsoft Corporation. All rights reserved.';
/** Seconds between 1601-01-01 (Windows epoch) and 1970-01-01 */
const WINDOWS_EPOCH_SECONDS = 11_644_473_600n;

const u32 = (x: number) => x >>> 0;
const rot16 = (x: number) => u32((x << 16) | (x >>> 16));
const mul = (x: number, y: number) => u32(Math.imul(x, y));
const add = (x: number, y: number) => u32(x + y);

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0').toUpperCase()).join('');

/** Little-endian 32-bit words of `bytes`, zero-padded, taken two at a time. */
const wordPairs = (bytes: Uint8Array): Array<[number, number]> => {
  const padded = new Uint8Array(Math.ceil(bytes.length / 8) * 8);
  padded.set(bytes);
  const view = new DataView(padded.buffer);
  const pairs: Array<[number, number]> = [];
  for (let at = 0; at < padded.length; at += 8) {
    pairs.push([view.getUint32(at, true), view.getUint32(at + 4, true)]);
  }
  return pairs;
};

/** First chain: each half of a pair is mixed on its own and accumulated. */
const chainOne = (pairs: Array<[number, number]>, keyLo: number, keyHi: number): [number, number] => {
  let total = 0;
  let tail = 0;
  for (const [lo, hi] of pairs) {
    const a = mul(rot16(add(mul(rot16(lo), 0xef0569fb), mul(lo, keyLo))), 0x76f50f34);
    total = add(total, add(mul(rot16(a), 0xc3efea97), a));
    const b = mul(rot16(add(mul(rot16(hi), 0xc31713db), mul(hi, keyHi))), 0x1881ce3c);
    tail = add(mul(rot16(b), 0x35bd1ec9), b);
    total = add(total, tail);
  }
  return [tail, total];
};

/** Second chain: a running state carried from pair to pair. */
const chainTwo = (pairs: Array<[number, number]>, keyLo: number, keyHi: number): [number, number] => {
  let state = 0;
  let total = 0;
  for (const [lo, hi] of pairs) {
    state = mul(add(state, lo), keyLo);
    state = mul(rot16(state), 0xcf98b111);
    state = mul(rot16(state), 0x87085b9f);
    state = mul(rot16(state), 0x12ceb96d);
    state = mul(rot16(state), 0x257e1d83);
    total = add(total, state);
    let mix = mul(add(hi, state), keyHi);
    mix = mul(rot16(mix), 0xa27416f5);
    mix = rot16(mul(rot16(mix), 0xd38396ff));
    state = mul(rot16(mul(mix, 0x7c932b89)), 0xbfa49f69);
    total = add(total, state);
  }
  return [state, total];
};

/** The `Sec-MS-GEC` token for the time `now` (ms since 1970). */
export const secMsGec = async (now: number = Date.now()): Promise<string> => {
  let seconds = BigInt(Math.floor(now / 1000)) + WINDOWS_EPOCH_SECONDS;
  seconds -= seconds % 300n;
  const fileTime = (seconds * 10_000_000n).toString();
  const input = new TextEncoder().encode(`${GEC_NOTICE}${fileTime}${TRUSTED_CLIENT_TOKEN}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
  const digestView = new DataView(digest.buffer);
  const keyLo = u32(digestView.getUint32(0, true) | 1);
  const keyHi = u32(digestView.getUint32(4, true) | 1);
  const pairs = wordPairs(input);
  const [one0, one1] = chainOne(pairs, keyLo, keyHi);
  const [two0, two1] = chainTwo(pairs, keyLo, keyHi);
  const checksum = new DataView(new ArrayBuffer(8));
  checksum.setUint32(0, one0 ^ two0, true);
  checksum.setUint32(4, one1 ^ two1, true);
  return `${hex(new Uint8Array(checksum.buffer))}-${hex(digest)}`;
};

// ---------------------------------------------------------------------------------------------
// Messages
//
// Text frames are HTTP-like: header lines, an empty line, the body. Binary frames start with
// the length of their header block (big-endian u16), then the header block, then the payload.

const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

const textMessage = (headers: Record<string, string>, body: string) =>
  `${Object.entries(headers)
    .map(([name, value]) => `${name}:${value}\r\n`)
    .join('')}\r\n${body}`;

/** The `Path` header of a frame's header block. */
const pathOf = (headerBlock: string) => /^Path:\s*(\S+)/im.exec(headerBlock)?.[1] ?? '';

const parseBinary = (frame: Uint8Array): { path: string; payload: Uint8Array } | null => {
  if (frame.byteLength < 2) return null;
  const headerLength = (frame[0]! << 8) | frame[1]!;
  if (frame.byteLength < 2 + headerLength) return null;
  const headerBlock = new TextDecoder().decode(frame.subarray(2, 2 + headerLength));
  return { path: pathOf(headerBlock), payload: frame.subarray(2 + headerLength) };
};

const escapeXml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** SSML prosody rate: 1.5 → "+50%", 0.8 → "-20%". */
const prosodyRate = (rate: number) => {
  const percent = Math.round((rate - 1) * 100);
  return `${percent >= 0 ? '+' : ''}${percent}%`;
};

export interface EdgeSpeechRequest {
  voice: EdgeVoice;
  /** Plain text: escaped here */
  text: string;
  /** Speaking rate, 1 = normal */
  rate: number;
}

interface Exchange {
  url: string;
  headers: Record<string, string>;
  messages: string[];
}

const prepareExchange = async ({ voice, text, rate }: EdgeSpeechRequest): Promise<Exchange> => {
  const requestId = randomHex(16).toLowerCase();
  const query = new URLSearchParams({
    'Ocp-Apim-Subscription-Key': TRUSTED_CLIENT_TOKEN,
    'Sec-MS-GEC': await secMsGec(),
    'Sec-MS-GEC-Version': `2-${EDGE_VERSION}`,
    ConnectionId: requestId,
  });
  const timestamp = new Date().toString();
  const config = {
    context: {
      synthesis: {
        audio: {
          metadataoptions: { sentenceBoundaryEnabled: false, wordBoundaryEnabled: false },
          outputFormat: OUTPUT_FORMAT,
        },
      },
    },
  };
  const ssml =
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${escapeXml(voice.lang)}">` +
    `<voice name="${escapeXml(voice.id)}"><prosody rate="${prosodyRate(rate)}">${escapeXml(text)}</prosody></voice>` +
    `</speak>`;
  return {
    url: `${SERVICE_URL}?${query}`,
    headers: {
      'User-Agent':
        `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
        `Chrome/${EDGE_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_MAJOR}.0.0.0`,
      Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      Cookie: `muid=${randomHex(16)};`,
      'Accept-Language': 'en-US,en;q=0.9',
      'Accept-Encoding': 'gzip, deflate, br, zstd',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    },
    messages: [
      textMessage(
        { 'X-Timestamp': timestamp, 'Content-Type': 'application/json; charset=utf-8', Path: 'speech.config' },
        JSON.stringify(config),
      ),
      textMessage(
        { 'X-RequestId': requestId, 'X-Timestamp': timestamp, 'Content-Type': 'application/ssml+xml', Path: 'ssml' },
        ssml,
      ),
    ],
  };
};

// ---------------------------------------------------------------------------------------------
// Transports

type Incoming =
  | { kind: 'text'; data: string }
  | { kind: 'binary'; data: Uint8Array }
  | { kind: 'failed'; reason: string };

interface Channel {
  send(message: string): Promise<void>;
  close(): void;
}

type OpenChannel = (
  url: string,
  headers: Record<string, string>,
  deliver: (message: Incoming) => void,
) => Promise<Channel>;

/** The Tauri WebSocket plugin: a server close arrives as `Close`, a read error as a string. */
const openTauriChannel: OpenChannel = async (url, headers, deliver) => {
  const { default: TauriWebSocket } = await import('@tauri-apps/plugin-websocket');
  const socket = await TauriWebSocket.connect(url, { headers });
  const unlisten = socket.addListener((message) => {
    if (typeof message === 'string') deliver({ kind: 'failed', reason: message });
    else if (message.type === 'Text') deliver({ kind: 'text', data: message.data });
    else if (message.type === 'Binary') deliver({ kind: 'binary', data: new Uint8Array(message.data) });
    else if (message.type === 'Close') deliver({ kind: 'failed', reason: 'the service closed the connection' });
  });
  return {
    send: (message) => socket.send(message),
    close: () => {
      unlisten();
      void socket.disconnect().catch(() => {});
    },
  };
};

/** The WebView's WebSocket (browser preview): no custom headers. */
const openBrowserChannel: OpenChannel = (url, _headers, deliver) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    let open = false;
    socket.onopen = () => {
      open = true;
      resolve({
        send: async (message) => socket.send(message),
        close: () => {
          socket.onclose = socket.onerror = socket.onmessage = null;
          socket.close();
        },
      });
    };
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') deliver({ kind: 'text', data: event.data });
      else if (event.data instanceof ArrayBuffer) deliver({ kind: 'binary', data: new Uint8Array(event.data) });
    };
    socket.onerror = () => (open ? deliver({ kind: 'failed', reason: 'WebSocket error' }) : reject(new Error('WebSocket error')));
    socket.onclose = () => open && deliver({ kind: 'failed', reason: 'the service closed the connection' });
  });

// ---------------------------------------------------------------------------------------------
// Synthesis

/** The service answered without audio (e.g. only punctuation): asking again will not help. */
export class EdgeNoAudioError extends Error {
  constructor() {
    super('Edge returned no audio for this text');
    this.name = 'EdgeNoAudioError';
  }
}

/** One request on its own connection: resolves with the MP3 once the service ends the turn. */
const runExchange = (exchange: Exchange, openChannel: OpenChannel): Promise<Blob> =>
  new Promise((resolve, reject) => {
    const audio: Uint8Array[] = [];
    let channel: Channel | null = null;
    let done = false;
    let idle: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(idle);
      channel?.close();
      outcome();
    };
    const fail = (reason: string) => finish(() => reject(new Error(`Edge TTS: ${reason}`)));
    const watchIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => fail('no answer from the service'), IDLE_TIMEOUT_MS);
    };

    const onMessage = (message: Incoming) => {
      if (done) return;
      watchIdle();
      if (message.kind === 'failed') return fail(message.reason);
      if (message.kind === 'binary') {
        const frame = parseBinary(message.data);
        if (frame?.path === 'audio' && frame.payload.byteLength > 0) audio.push(frame.payload.slice());
        return;
      }
      const [headerBlock = ''] = message.data.split('\r\n\r\n', 1);
      if (pathOf(headerBlock) !== 'turn.end') return;
      finish(() =>
        audio.length > 0 ? resolve(new Blob(audio as BlobPart[], { type: 'audio/mpeg' })) : reject(new EdgeNoAudioError()),
      );
    };

    watchIdle();
    openChannel(exchange.url, exchange.headers, onMessage)
      .then(async (opened) => {
        if (done) return opened.close();
        channel = opened;
        for (const message of exchange.messages) await opened.send(message);
      })
      .catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
  });

/** Finished audio, most recently used last; replaying or going back costs no request. */
const cache = new Map<string, Blob>();
/** Requests on the way: the player and its prefetch may ask for the same sentence. */
const pending = new Map<string, Promise<Blob>>();

const remember = (key: string, audio: Blob) => {
  cache.delete(key);
  cache.set(key, audio);
  for (const oldest of cache.keys()) {
    if (cache.size <= CACHE_SIZE) break;
    cache.delete(oldest);
  }
};

/** Speaks `request.text` with an Edge voice: MP3, 24 kHz mono. */
export const synthesizeEdgeSpeech = (request: EdgeSpeechRequest): Promise<Blob> => {
  const key = `${request.voice.id}\n${request.rate}\n${request.text}`;
  const cached = cache.get(key);
  if (cached) {
    remember(key, cached);
    return Promise.resolve(cached);
  }
  const running = pending.get(key);
  if (running) return running;
  const job = prepareExchange(request)
    .then((exchange) => runExchange(exchange, isTauri() ? openTauriChannel : openBrowserChannel))
    .then((audio) => {
      remember(key, audio);
      return audio;
    })
    .finally(() => pending.delete(key));
  pending.set(key, job);
  return job;
};
