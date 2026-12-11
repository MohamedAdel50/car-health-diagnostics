/**
 * ELM327 protocol layer.
 *
 * Pure functions only: no DOM, no Bluetooth, no timers. Every byte an adapter
 * sends back goes through parseReply / parsePidReply / parseDtcReply, and the
 * unit tests in tests/elm327.test.js call these functions directly.
 */

export const ERRORS = Object.freeze({
  EMPTY: 'EMPTY',
  NO_DATA: 'NO_DATA',
  UNABLE_TO_CONNECT: 'UNABLE_TO_CONNECT',
  BUS_ERROR: 'BUS_ERROR',
  ADAPTER_ERROR: 'ADAPTER_ERROR',
  NEGATIVE_RESPONSE: 'NEGATIVE_RESPONSE',
  MALFORMED: 'MALFORMED',
  UNSUPPORTED: 'UNSUPPORTED',
  SHORT_REPLY: 'SHORT_REPLY',
});

export const ERROR_TEXT = Object.freeze({
  EMPTY: 'The adapter sent nothing back.',
  NO_DATA: 'The car did not answer that request, so it probably does not report this value.',
  UNABLE_TO_CONNECT: 'The adapter could not reach the car. Check the ignition is on and the adapter is fully seated.',
  BUS_ERROR: 'The car bus returned an error. Try again with the engine running.',
  ADAPTER_ERROR: 'The adapter rejected that command.',
  NEGATIVE_RESPONSE: 'The car refused this request.',
  MALFORMED: 'The adapter reply could not be read.',
  UNSUPPORTED: 'This car does not report this value.',
  SHORT_REPLY: 'The reply was shorter than this value needs.',
});

const NOISE = [/^SEARCHING\.*$/, /^BUSINIT.*$/, /^\.+$/, /^STOPPED$/, /^WAITING\.*$/];

const STATUS_WORDS = new Map([
  ['NODATA', ERRORS.NO_DATA],
  ['UNABLETOCONNECT', ERRORS.UNABLE_TO_CONNECT],
  ['NOCONNECTION', ERRORS.UNABLE_TO_CONNECT],
  ['CANERROR', ERRORS.BUS_ERROR],
  ['BUSERROR', ERRORS.BUS_ERROR],
  ['BUSINIT:ERROR', ERRORS.BUS_ERROR],
  ['BUFFERFULL', ERRORS.ADAPTER_ERROR],
  ['ERROR', ERRORS.ADAPTER_ERROR],
  ['?', ERRORS.ADAPTER_ERROR],
  ['STOPPED', ERRORS.ADAPTER_ERROR],
  ['LVRESET', ERRORS.ADAPTER_ERROR],
]);

function compact(text) {
  return String(text).replace(/\s+/g, '').toUpperCase();
}

/**
 * Turn a raw adapter reply into clean upper-case data lines.
 * Removes the command echo, the '>' prompt, blank lines and ELM status noise
 * such as "SEARCHING..." (which can arrive glued to the first data line).
 */
export function normalizeReply(raw, sentCommand = '') {
  if (typeof raw !== 'string') throw new TypeError('raw reply must be a string');
  const echo = compact(sentCommand);
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const kept = [];
  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^SEARCHING\.*\s*/i, '').trim();
    line = line.replace(/>+$/, '').trim();
    if (!line) continue;
    const squeezed = compact(line);
    if (!squeezed) continue;
    if (echo && squeezed === echo) continue;
    if (NOISE.some((re) => re.test(squeezed))) continue;
    kept.push(line.toUpperCase());
  }
  return kept;
}

/**
 * Parse one line of hex bytes. Handles the "0: 41 0C 1A F8" frame-index form
 * that ELM327 uses for multi-frame replies. Returns [] for an empty line,
 * null when the line is not valid hex.
 */
export function parseHexLine(line) {
  let text = String(line).trim();
  const indexed = /^([0-9A-Fa-f])\s*:\s*(.*)$/.exec(text);
  if (indexed) text = indexed[2];
  text = text.replace(/\s+/g, '').toUpperCase();
  if (!text) return [];
  if (!/^[0-9A-F]+$/.test(text)) return null;
  if (text.length % 2 !== 0) return null;
  const out = [];
  for (let i = 0; i < text.length; i += 2) out.push(parseInt(text.slice(i, i + 2), 16));
  return out;
}

/**
 * Parse a whole reply into { status, lines, bytes }.
 * status is 'OK' or one of ERRORS.
 */
export function parseReply(raw, sentCommand = '') {
  const lines = normalizeReply(raw, sentCommand);
  if (lines.length === 0) return { status: ERRORS.EMPTY, lines, bytes: [] };
  const bytes = [];
  for (const line of lines) {
    const squeezed = compact(line);
    const word = STATUS_WORDS.get(squeezed);
    if (word) return { status: word, lines, bytes: [] };
    if (/^ERR[0-9A-F]*$/.test(squeezed)) return { status: ERRORS.ADAPTER_ERROR, lines, bytes: [] };
    const parsed = parseHexLine(line);
    if (parsed === null) return { status: ERRORS.MALFORMED, lines, bytes: [] };
    bytes.push(...parsed);
  }
  if (bytes.length === 0) return { status: ERRORS.EMPTY, lines, bytes };
  if (bytes[0] === 0x7f) {
    return {
      status: ERRORS.NEGATIVE_RESPONSE,
      lines,
      bytes,
      service: bytes[1],
      code: bytes[2],
    };
  }
  return { status: 'OK', lines, bytes };
}

const round = (value, places) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/**
 * Live-data decoders. `min` is the number of data bytes the value needs.
 */
export const DECODERS = {
  0x04: { label: 'Engine load', unit: '%', min: 1, decode: (d) => round((d[0] * 100) / 255, 1) },
  0x05: { label: 'Coolant temperature', unit: '°C', min: 1, decode: (d) => d[0] - 40 },
  0x0b: { label: 'Intake manifold pressure', unit: 'kPa', min: 1, decode: (d) => d[0] },
  0x0c: { label: 'Engine speed', unit: 'rpm', min: 2, decode: (d) => round(((d[0] << 8) + d[1]) / 4, 0) },
  0x0d: { label: 'Vehicle speed', unit: 'km/h', min: 1, decode: (d) => d[0] },
  0x0e: { label: 'Timing advance', unit: '°', min: 1, decode: (d) => round(d[0] / 2 - 64, 1) },
  0x0f: { label: 'Intake air temperature', unit: '°C', min: 1, decode: (d) => d[0] - 40 },
  0x10: { label: 'Mass air flow', unit: 'g/s', min: 2, decode: (d) => round(((d[0] << 8) + d[1]) / 100, 2) },
  0x11: { label: 'Throttle position', unit: '%', min: 1, decode: (d) => round((d[0] * 100) / 255, 1) },
  0x1f: { label: 'Run time since start', unit: 's', min: 2, decode: (d) => (d[0] << 8) + d[1] },
  0x2f: { label: 'Fuel level', unit: '%', min: 1, decode: (d) => round((d[0] * 100) / 255, 1) },
  0x42: { label: 'Battery voltage', unit: 'V', min: 2, decode: (d) => round(((d[0] << 8) + d[1]) / 1000, 2) },
  0x5c: { label: 'Engine oil temperature', unit: '°C', min: 1, decode: (d) => d[0] - 40 },
};

/** PIDs the app polls for the live screen, in display order. */
export const LIVE_PIDS = [0x0c, 0x05, 0x0d, 0x42, 0x0f, 0x11, 0x04, 0x10];

export function buildPidCommand(pid) {
  return `01${Number(pid).toString(16).toUpperCase().padStart(2, '0')}`;
}

/**
 * Decode a live-data reply for one PID.
 * Returns { ok:true, value, unit, label, bytes, data } or { ok:false, error }.
 */
export function parsePidReply(pid, raw, sentCommand = buildPidCommand(pid)) {
  const id = Number(pid);
  const reply = parseReply(raw, sentCommand);
  if (reply.status !== 'OK') {
    return { ok: false, error: reply.status, bytes: reply.bytes || [] };
  }
  const bytes = reply.bytes;
  let at = -1;
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0x41 && bytes[i + 1] === id) {
      at = i;
      break;
    }
  }
  if (at === -1) return { ok: false, error: ERRORS.MALFORMED, bytes };
  const data = bytes.slice(at + 2);
  const decoder = DECODERS[id];
  if (!decoder) return { ok: false, error: ERRORS.UNSUPPORTED, bytes, data };
  if (data.length < decoder.min) return { ok: false, error: ERRORS.SHORT_REPLY, bytes, data };
  return {
    ok: true,
    pid: id,
    value: decoder.decode(data),
    unit: decoder.unit,
    label: decoder.label,
    bytes,
    data,
  };
}

/**
 * Mode 01 PID 00/20/40: which PIDs the car supports.
 */
export function parseSupportedPids(raw, sentCommand = '0100', base = 0) {
  const reply = parseReply(raw, sentCommand);
  if (reply.status !== 'OK') return { ok: false, error: reply.status, pids: [] };
  const bytes = reply.bytes;
  let at = -1;
  for (let i = 0; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 0x41 && bytes[i + 1] === base / 0x20) {
      at = i;
      break;
    }
  }
  if (at === -1) return { ok: false, error: ERRORS.MALFORMED, pids: [] };
  const data = bytes.slice(at + 2, at + 6);
  if (data.length < 4) return { ok: false, error: ERRORS.SHORT_REPLY, pids: [] };
  const pids = [];
  for (let i = 0; i < 32; i += 1) {
    const byte = data[Math.floor(i / 8)];
    const bit = 7 - (i % 8);
    if ((byte >> bit) & 1) pids.push(base + i + 1);
  }
  return { ok: true, pids };
}

/**
 * Mode 01 PID 01: MIL state and how many stored codes the car reports.
 */
export function parseMonitorStatus(raw, sentCommand = '0101') {
  const parsed = parseReply(raw, sentCommand);
  if (parsed.status !== 'OK') return { ok: false, error: parsed.status };
  const bytes = parsed.bytes;
  let at = -1;
  for (let i = 0; i + 2 < bytes.length; i += 1) {
    if (bytes[i] === 0x41 && bytes[i + 1] === 0x01) {
      at = i;
      break;
    }
  }
  if (at === -1 || bytes.length < at + 3) return { ok: false, error: ERRORS.MALFORMED };
  const a = bytes[at + 2];
  return { ok: true, milOn: (a & 0x80) !== 0, dtcCount: a & 0x7f };
}

/** Two bytes to a DTC string such as P0133. */
export function decodeDtc(hi, lo) {
  const systems = ['P', 'C', 'B', 'U'];
  const first = systems[(hi >> 6) & 0x03];
  const second = (hi >> 4) & 0x03;
  const third = (hi & 0x0f).toString(16).toUpperCase();
  const fourth = ((lo >> 4) & 0x0f).toString(16).toUpperCase();
  const fifth = (lo & 0x0f).toString(16).toUpperCase();
  return `${first}${second}${third}${fourth}${fifth}`;
}

/**
 * Decode a fault-code reply. mode 3 = stored, 7 = pending, 10 (0x0A) = permanent.
 * An empty list with ok:true means the car has no codes in that group.
 */
export function parseDtcReply(raw, sentCommand = '03', mode = 3) {
  const reply = parseReply(raw, sentCommand);
  if (reply.status === ERRORS.NO_DATA) return { ok: true, codes: [], empty: true };
  if (reply.status !== 'OK') return { ok: false, error: reply.status, codes: [] };
  const service = mode + 0x40;
  const at = reply.bytes.indexOf(service);
  if (at === -1) return { ok: false, error: ERRORS.MALFORMED, codes: [] };
  let data = reply.bytes.slice(at + 1);
  if (data.length % 2 === 1) data = data.slice(0, data.length - 1);
  const codes = [];
  const seen = new Set();
  for (let i = 0; i + 1 < data.length; i += 2) {
    const hi = data[i];
    const lo = data[i + 1];
    if (hi === 0 && lo === 0) continue;
    const code = decodeDtc(hi, lo);
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return { ok: true, codes };
}

/** Commands sent once after connecting, in order. */
export const INIT_COMMANDS = ['ATZ', 'ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATSP0'];

/** Human text for an error code. */
export function errorText(code) {
  return ERROR_TEXT[code] || 'Unknown adapter error.';
}
