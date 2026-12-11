/**
 * Car Health - UI layer.
 *
 * The protocol work lives in elm327.js and the code knowledge in dtc.js.
 * This file only moves data between a transport (simulator or Bluetooth),
 * the screens, and the report.
 */

import {
  LIVE_PIDS,
  DECODERS,
  INIT_COMMANDS,
  buildPidCommand,
  parsePidReply,
  parseDtcReply,
  parseMonitorStatus,
  errorText,
} from './elm327.js';
import { explain, worstSeverity } from './dtc.js';

const $ = (selector) => document.querySelector(selector);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = {
  session: null,
  sourceName: '',
  startedAt: null,
  pollTimer: null,
  pollBusy: false,
  scanning: false,
  readings: new Map(),
  groups: { stored: [], pending: [], permanent: [] },
  mil: null,
  notes: [],
  endedAt: null,
};

/* ------------------------------------------------------------------ */
/* Transports                                                          */
/* ------------------------------------------------------------------ */

/**
 * A simulated car. It answers the same AT and OBD commands a real adapter
 * does, with raw ELM327 text, so the parsing layer is exercised for real.
 */
class SimulatedAdapter {
  constructor() {
    this.name = 'Simulated car - 1.6 petrol, 92,400 km';
    this.t0 = performance.now();
    this.greeted = false;
  }

  async connect() {
    await sleep(300);
    return this.name;
  }

  async disconnect() {}

  elapsed() {
    return (performance.now() - this.t0) / 1000;
  }

  drive() {
    const t = this.elapsed() % 40;
    let rpm;
    let speed;
    let throttle;
    if (t < 8) {
      rpm = 790 + 25 * Math.sin(t * 3);
      speed = 0;
      throttle = 11;
    } else if (t < 18) {
      const p = (t - 8) / 10;
      rpm = 800 + 2250 * p + 45 * Math.sin(t * 4);
      speed = 95 * p;
      throttle = 24 + 36 * p;
    } else if (t < 30) {
      rpm = 2380 + 60 * Math.sin(t * 1.7);
      speed = 96 + 3 * Math.sin(t * 0.6);
      throttle = 18 + 4 * Math.sin(t * 1.2);
    } else {
      const p = (t - 30) / 10;
      rpm = 2380 - 1520 * p;
      speed = 96 - 96 * p;
      throttle = 18 - 12 * p;
    }
    const warm = Math.min(1, this.elapsed() / 26);
    return {
      rpm,
      speed,
      throttle,
      coolant: 41 + 49 * warm + 1.4 * Math.sin(t * 0.4),
      intake: 30 + 1.2 * Math.sin(t * 0.2),
      volts: 13.92 + 0.11 * Math.sin(t * 0.9),
      load: Math.min(100, throttle * 1.7),
      maf: 2.1 + rpm * 0.0034 + throttle * 0.05,
    };
  }

  static bytes2(value) {
    const v = Math.max(0, Math.min(65535, Math.round(value * 4)));
    return [((v >> 8) & 0xff).toString(16).padStart(2, '0'), (v & 0xff).toString(16).padStart(2, '0')];
  }

  static byte(value) {
    return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  }

  async send(command) {
    await sleep(28 + Math.random() * 40);
    const cmd = String(command).replace(/\s+/g, '').toUpperCase();
    const echo = `${cmd}\r`;
    if (cmd.startsWith('AT')) {
      if (cmd === 'ATZ') return `${echo}\r\rELM327 v1.5\r\r>`;
      return `${echo}OK\r\r>`;
    }
    const car = this.drive();
    let payload;
    switch (cmd) {
      case '0100': {
        const searching = this.greeted ? '' : 'SEARCHING...\r';
        this.greeted = true;
        return `${echo}${searching}41 00 BE 1F A8 13\r\r>`;
      }
      case '0101':
        payload = '41 01 83 03 65 04';
        break;
      case '0104':
        payload = `41 04 ${SimulatedAdapter.byte((car.load * 255) / 100)}`;
        break;
      case '0105':
        payload = `41 05 ${SimulatedAdapter.byte(car.coolant + 40)}`;
        break;
      case '010C': {
        const [hi, lo] = SimulatedAdapter.bytes2(car.rpm);
        payload = `41 0C ${hi} ${lo}`;
        break;
      }
      case '010D':
        payload = `41 0D ${SimulatedAdapter.byte(car.speed)}`;
        break;
      case '010F':
        payload = `41 0F ${SimulatedAdapter.byte(car.intake + 40)}`;
        break;
      case '0110': {
        const maf = Math.round(car.maf * 100);
        payload = `41 10 ${SimulatedAdapter.byte(maf / 256)} ${SimulatedAdapter.byte(maf % 256)}`;
        break;
      }
      case '0111':
        payload = `41 11 ${SimulatedAdapter.byte((car.throttle * 255) / 100)}`;
        break;
      case '0142': {
        const mv = Math.round(car.volts * 1000);
        payload = `41 42 ${SimulatedAdapter.byte(mv / 256)} ${SimulatedAdapter.byte(mv % 256)}`;
        break;
      }
      case '03':
        return `${echo}43 03 01 01 71 00 00 00\r\r>`;
      case '07':
        return `${echo}47 04 20 00 00\r\r>`;
      case '0A':
        return `${echo}4A 00 00\r\r>`;
      case '0902':
        return `${echo}NO DATA\r\r>`;
      default:
        return `${echo}?\r\r>`;
    }
    return `${echo}${payload}\r\r>`;
  }
}

const BLE_SERVICES = [
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '000018f0-0000-1000-8000-00805f9b34fb',
];

/**
 * A real Bluetooth Low Energy adapter. Cheap ELM327 clones use one of a few
 * UART services; the code finds the writable and notifying characteristics
 * instead of assuming one UUID.
 */
class BleAdapter {
  constructor() {
    this.name = 'Bluetooth adapter';
    this.device = null;
    this.writeChar = null;
    this.buffer = '';
    this.waiting = null;
    this.onDrop = null;
  }

  async connect() {
    if (!('bluetooth' in navigator)) {
      throw new Error('This browser cannot use Bluetooth. Use Chrome or Edge on Android, or Chrome on a computer.');
    }
    const device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: BLE_SERVICES,
    });
    this.device = device;
    device.addEventListener('gattserverdisconnected', () => {
      if (this.onDrop) this.onDrop();
    });
    const server = await device.gatt.connect();
    const services = await server.getPrimaryServices();
    for (const service of services) {
      const chars = await service.getCharacteristics();
      for (const char of chars) {
        const props = char.properties;
        if (!this.writeChar && (props.write || props.writeWithoutResponse)) this.writeChar = char;
        if (!this.notifyChar && (props.notify || props.indicate)) this.notifyChar = char;
      }
      if (this.writeChar && this.notifyChar) break;
    }
    if (!this.writeChar || !this.notifyChar) {
      throw new Error('That device does not look like an OBD-II adapter: no readable data channel was found.');
    }
    await this.notifyChar.startNotifications();
    this.notifyChar.addEventListener('characteristicvaluechanged', (event) => {
      const chunk = new TextDecoder().decode(event.target.value);
      this.buffer += chunk;
      if (this.waiting && this.buffer.includes('>')) {
        const reply = this.buffer;
        this.buffer = '';
        const done = this.waiting;
        this.waiting = null;
        done(reply);
      }
    });
    this.name = device.name || 'Bluetooth adapter';
    return this.name;
  }

  async send(command, timeoutMs = 4000) {
    if (!this.writeChar) throw new Error('The adapter is not connected.');
    this.buffer = '';
    const answer = new Promise((resolve, reject) => {
      this.waiting = resolve;
      this.timer = setTimeout(() => {
        this.waiting = null;
        reject(new Error('The adapter did not answer in time.'));
      }, timeoutMs);
    });
    const encoder = new TextEncoder();
    const write = this.writeChar.writeValueWithoutResponse
      ? this.writeChar.writeValueWithoutResponse(encoder.encode(`${command}\r`))
      : this.writeChar.writeValue(encoder.encode(`${command}\r`));
    await write;
    try {
      return await answer;
    } finally {
      clearTimeout(this.timer);
    }
  }

  async disconnect() {
    try {
      if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
    } catch (err) {
      /* already gone */
    }
    this.writeChar = null;
  }
}

/* ------------------------------------------------------------------ */
/* Session: the commands the app actually sends                        */
/* ------------------------------------------------------------------ */

class ElmSession {
  constructor(transport) {
    this.transport = transport;
  }

  async init() {
    for (const command of INIT_COMMANDS) {
      try {
        await this.transport.send(command, 6000);
      } catch (err) {
        if (command === 'ATZ') continue;
        throw err;
      }
    }
  }

  async readPid(pid) {
    const command = buildPidCommand(pid);
    const raw = await this.transport.send(command);
    return parsePidReply(pid, raw, command);
  }

  async readCodes(mode) {
    const command = mode.toString(16).toUpperCase().padStart(2, '0');
    const raw = await this.transport.send(command, 6000);
    return parseDtcReply(raw, command, mode);
  }

  async readMonitor() {
    return parseMonitorStatus(await this.transport.send('0101'), '0101');
  }
}

/* ------------------------------------------------------------------ */
/* Screens                                                             */
/* ------------------------------------------------------------------ */

function setScreen(name) {
  document.querySelectorAll('.screen').forEach((el) => {
    el.classList.toggle('is-active', el.id === `screen-${name}`);
  });
  document.querySelectorAll('.tab').forEach((el) => {
    el.classList.toggle('is-active', el.dataset.screen === name);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function setStatus(text, kind) {
  const pill = $('#status-pill');
  pill.className = `pill${kind ? ` is-${kind}` : ''}`;
  $('#status-text').textContent = text;
}

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(el.timer);
  el.timer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

const esc = (value) =>
  String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));

/* ------------------------------------------------------------------ */
/* Live readings                                                       */
/* ------------------------------------------------------------------ */

function buildGaugeCards() {
  const grid = $('#live-grid');
  grid.innerHTML = '';
  for (const pid of LIVE_PIDS) {
    const decoder = DECODERS[pid];
    const card = document.createElement('div');
    card.className = 'gauge is-stale';
    card.dataset.pid = String(pid);
    card.innerHTML = `<span class="label">${esc(decoder.label)}</span><span class="reading">--<small>${esc(decoder.unit)}</small></span>`;
    grid.append(card);
  }
}

function formatValue(pid, value) {
  if (pid === 0x42) return Number(value).toFixed(2);
  if (pid === 0x10) return Number(value).toFixed(2);
  if (Number.isInteger(value)) return String(value);
  return Number(value).toFixed(1);
}

function severityFor(pid, value) {
  if (pid === 0x05) return value >= 105 ? 'bad' : value >= 100 ? 'warn' : '';
  if (pid === 0x42) return value < 12 || value > 15 ? 'bad' : value < 12.4 ? 'warn' : '';
  if (pid === 0x0c) return value > 6200 ? 'warn' : '';
  return '';
}

function updateReading(pid, result) {
  const current = state.readings.get(pid) || { min: result.value, max: result.value };
  state.readings.set(pid, {
    label: result.label,
    unit: result.unit,
    value: result.value,
    min: Math.min(current.min, result.value),
    max: Math.max(current.max, result.value),
  });
  const card = document.querySelector(`.gauge[data-pid="${pid}"]`);
  if (!card) return;
  card.classList.remove('is-stale');
  const tone = severityFor(pid, result.value);
  card.classList.toggle('is-warn', tone === 'warn');
  card.classList.toggle('is-bad', tone === 'bad');
  card.querySelector('.reading').innerHTML = `${esc(formatValue(pid, result.value))}<small>${esc(result.unit)}</small>`;
}

function noteOnce(text) {
  if (!state.notes.includes(text)) state.notes.push(text);
}

async function pollOnce() {
  if (!state.session || state.pollBusy || state.scanning) return;
  state.pollBusy = true;
  try {
    for (const pid of LIVE_PIDS) {
      if (!state.session) break;
      const result = await state.session.readPid(pid);
      if (result.ok) updateReading(pid, result);
      else if (result.error !== 'NO_DATA') noteOnce(errorText(result.error));
      await sleep(50);
    }
  } catch (err) {
    handleTransportError(err);
  } finally {
    state.pollBusy = false;
  }
}

function startPolling() {
  stopPolling();
  const loop = async () => {
    if (!state.session) return;
    await pollOnce();
    if (state.session) state.pollTimer = setTimeout(loop, 350);
  };
  loop();
}

function stopPolling() {
  if (state.pollTimer) clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function handleTransportError(err) {
  stopPolling();
  const message = err && err.message ? err.message : 'The connection to the adapter was lost.';
  noteOnce(message);
  setStatus('Connection lost', 'bad');
  state.session = null;
  state.endedAt = new Date();
  toast(message);
}

/* ------------------------------------------------------------------ */
/* Fault codes                                                         */
/* ------------------------------------------------------------------ */

const SEVERITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };

function codeCard(item) {
  const known = item.known ? '' : '<span class="badge unknown">not in dictionary</span>';
  return `
    <article class="code sev-${esc(item.severity)}">
      <div class="code-head">
        <span class="code-id">${esc(item.code)}</span>
        <span class="badge ${esc(item.severity)}">${esc(SEVERITY_LABEL[item.severity] || item.severity)}</span>
        ${known}
      </div>
      <p class="code-title">${esc(item.title)}</p>
      <h4>Likely causes</h4>
      <ul>${item.causes.map((cause) => `<li>${esc(cause)}</li>`).join('')}</ul>
      <h4>What to do</h4>
      <ul>${item.actions.map((action) => `<li>${esc(action)}</li>`).join('')}</ul>
    </article>`;
}

function renderCodes() {
  const host = $('#codes-list');
  const groups = [
    ['stored', 'Stored codes (confirmed by the car)'],
    ['pending', 'Pending codes (seen once, not confirmed yet)'],
    ['permanent', 'Permanent codes (cleared only by the car itself)'],
  ];
  const total = groups.reduce((sum, [key]) => sum + state.groups[key].length, 0);
  if (total === 0) {
    host.innerHTML = '<div class="empty">No fault codes in any group. The car reports no stored, pending or permanent codes.</div>';
    return;
  }
  host.innerHTML = groups
    .filter(([key]) => state.groups[key].length > 0)
    .map(([key, title]) => `
      <h3 class="group-title">${esc(title)} - ${state.groups[key].length}</h3>
      ${state.groups[key].map(codeCard).join('')}`)
    .join('');
}

function updateCodeMeta() {
  const stored = state.groups.stored.length;
  const pending = state.groups.pending.length;
  const permanent = state.groups.permanent.length;
  const total = stored + pending + permanent;
  const el = $('#meta-codes');
  if (state.session === null && !state.startedAt) {
    el.textContent = 'not read';
    return;
  }
  el.textContent = total === 0 ? 'none found' : `${total} found`;
  if (state.mil === true) el.textContent += ' (engine light on)';
}

async function scanCodes() {
  if (!state.session) {
    toast('Connect to the car first.');
    return;
  }
  if (state.scanning) return;
  state.scanning = true;
  const button = $('#btn-scan');
  button.disabled = true;
  button.textContent = 'Reading codes...';
  try {
    const stored = await state.session.readCodes(3);
    const pending = await state.session.readCodes(7);
    const permanent = await state.session.readCodes(0x0a);
    const monitor = await state.session.readMonitor();
    state.mil = monitor.ok ? monitor.milOn : null;
    state.groups = {
      stored: stored.ok ? stored.codes.map(explain) : [],
      pending: pending.ok ? pending.codes.map(explain) : [],
      permanent: permanent.ok ? permanent.codes.map(explain) : [],
    };
    for (const result of [stored, pending, permanent]) {
      if (!result.ok) noteOnce(`Could not read one code group: ${errorText(result.error)}`);
    }
    renderCodes();
    updateCodeMeta();
    renderReport();
    const total = state.groups.stored.length + state.groups.pending.length + state.groups.permanent.length;
    toast(total === 0 ? 'No fault codes found.' : `${total} code${total === 1 ? '' : 's'} found.`);
    setScreen('codes');
  } catch (err) {
    handleTransportError(err);
  } finally {
    state.scanning = false;
    button.disabled = false;
    button.textContent = 'Read fault codes';
  }
}

/* ------------------------------------------------------------------ */
/* Report                                                              */
/* ------------------------------------------------------------------ */

function formatDate(date) {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch (err) {
    return date.toString();
  }
}

function durationText(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes} min ${seconds} s` : `${seconds} s`;
}

function reportModel() {
  const started = state.startedAt || new Date();
  const ended = state.endedAt || new Date();
  const allCodes = [...state.groups.stored, ...state.groups.pending, ...state.groups.permanent];
  return {
    generated: ended,
    started,
    duration: durationText(ended - started),
    source: state.sourceName || 'Not connected',
    mil: state.mil,
    groups: state.groups,
    worst: worstSeverity(allCodes),
    readings: [...state.readings.entries()].map(([pid, value]) => ({ pid, ...value })),
    notes: state.notes,
  };
}

function reportBody(model, standalone) {
  const codeSections = [
    ['Stored codes', model.groups.stored],
    ['Pending codes', model.groups.pending],
    ['Permanent codes', model.groups.permanent],
  ];
  const codeBlocks = codeSections
    .filter(([, list]) => list.length > 0)
    .map(([title, list]) => `
      <h2>${esc(title)} (${list.length})</h2>
      ${list.map((item) => `
        <div class="code-block">
          <p><strong>${esc(item.code)}</strong> - ${esc(item.title)} <span class="sev sev-${esc(item.severity)}">${esc(SEVERITY_LABEL[item.severity] || item.severity)}</span></p>
          <p style="color:#475467">Likely causes: ${esc(item.causes.join('; '))}</p>
          <p style="color:#475467">What to do: ${esc(item.actions.join('; '))}</p>
        </div>`).join('')}`)
    .join('');

  const noCodes = model.groups.stored.length + model.groups.pending.length + model.groups.permanent.length === 0
    ? '<p>The car reported no stored, pending or permanent fault codes in this session.</p>'
    : '';

  const readingRows = model.readings.length
    ? model.readings.map((row) => `
        <tr>
          <td>${esc(row.label)}</td>
          <td>${esc(formatValue(row.pid, row.value))} ${esc(row.unit)}</td>
          <td>${esc(formatValue(row.pid, row.min))} ${esc(row.unit)}</td>
          <td>${esc(formatValue(row.pid, row.max))} ${esc(row.unit)}</td>
        </tr>`).join('')
    : '<tr><td colspan="4">No live data was recorded.</td></tr>';

  const milText = model.mil === true ? 'Yes, the engine warning light is on' : model.mil === false ? 'No' : 'Not reported';

  const body = `
    <h1>Car health report</h1>
    <p class="sub">Generated ${esc(formatDate(model.generated))}</p>
    <h2>Session</h2>
    <table>
      <tr><th>Source</th><td>${esc(model.source)}</td></tr>
      <tr><th>Started</th><td>${esc(formatDate(model.started))}</td></tr>
      <tr><th>Length</th><td>${esc(model.duration)}</td></tr>
      <tr><th>Engine warning light</th><td>${esc(milText)}</td></tr>
      <tr><th>Worst code severity</th><td>${esc(model.worst ? SEVERITY_LABEL[model.worst] : 'No codes')}</td></tr>
    </table>
    ${codeBlocks || `<h2>Fault codes</h2>${noCodes}`}
    <h2>Live readings</h2>
    <table>
      <thead><tr><th>Value</th><th>Last</th><th>Lowest</th><th>Highest</th></tr></thead>
      <tbody>${readingRows}</tbody>
    </table>
    ${model.notes.length ? `<h2>Adapter notes</h2><ul>${model.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
    <h2>What this report is</h2>
    <p>The readings and codes above come from the car's own OBD-II self-diagnostics through an ELM327 adapter. The explanations are general guidance from a built-in dictionary, not a workshop diagnosis. Manufacturer-specific codes, and anything outside the engine and emission systems, need the maker's own software.</p>
    <p class="foot">Car Health - OBD-II diagnostics<br>Designed by Eng. Mohamed Adel</p>`;

  if (!standalone) return body;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Car health report</title>
    <style>
      body{font-family:"Segoe UI",system-ui,Arial,sans-serif;color:#101828;margin:24px auto;max-width:760px;padding:0 18px;line-height:1.5}
      h1{font-size:22px;margin:0 0 2px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.7px;color:#344054;margin:22px 0 8px;border-bottom:1px solid #e4e7ec;padding-bottom:5px}
      .sub{color:#475467;font-size:13px;margin:0 0 8px}
      table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:6px 8px 6px 0;border-bottom:1px solid #eef0f3;vertical-align:top}
      th{color:#667085;font-size:11px;text-transform:uppercase;letter-spacing:.5px}
      .code-block{margin-bottom:12px}.code-block p{margin:2px 0}
      .sev{font-weight:700}.sev-critical,.sev-high{color:#b42318}.sev-medium{color:#b54708}.sev-low{color:#175cd3}
      .foot{margin-top:26px;padding-top:12px;border-top:1px solid #e4e7ec;color:#475467;font-size:11.5px}
    </style></head><body>${body}</body></html>`;
}

function renderReport() {
  $('#report-preview').innerHTML = reportBody(reportModel(), false);
}

function shareText() {
  const model = reportModel();
  const lines = [
    'Car health report',
    `Generated: ${formatDate(model.generated)}`,
    `Source: ${model.source}`,
    `Session: ${model.duration}`,
    '',
  ];
  const groups = [['Stored', model.groups.stored], ['Pending', model.groups.pending], ['Permanent', model.groups.permanent]];
  const codes = groups.filter(([, list]) => list.length);
  if (!codes.length) lines.push('Fault codes: none found.');
  for (const [title, list] of codes) {
    lines.push(`${title} codes:`);
    for (const item of list) lines.push(`- ${item.code} (${SEVERITY_LABEL[item.severity]}): ${item.title}`);
  }
  if (model.readings.length) {
    lines.push('', 'Last live readings:');
    for (const row of model.readings) lines.push(`- ${row.label}: ${formatValue(row.pid, row.value)} ${row.unit}`);
  }
  lines.push('', 'Designed by Eng. Mohamed Adel');
  return lines.join('\n');
}

async function shareReport() {
  const text = shareText();
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Car health report', text });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast('Report copied. Paste it anywhere.');
  } catch (err) {
    toast('Sharing is not available in this browser.');
  }
}

function downloadReport() {
  const html = reportBody(reportModel(), true);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const blob = new Blob([html], { type: 'text/html' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = `car-health-report-${stamp}.html`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 4000);
  toast('Report saved to your downloads.');
}

function printReport() {
  $('#report-print').innerHTML = `<div class="report">${reportBody(reportModel(), false)}</div>`;
  setTimeout(() => window.print(), 120);
}

/* ------------------------------------------------------------------ */
/* Connect and disconnect                                              */
/* ------------------------------------------------------------------ */

async function connectWith(transport) {
  const simButton = $('#btn-sim');
  const bleButton = $('#btn-ble');
  simButton.disabled = true;
  bleButton.disabled = true;
  try {
    const name = await transport.connect();
    state.sourceName = name || 'Adapter';
    state.startedAt = new Date();
    state.endedAt = null;
    state.readings = new Map();
    state.groups = { stored: [], pending: [], permanent: [] };
    state.mil = null;
    state.notes = [];
    const session = new ElmSession(transport);
    await session.init();
    state.session = session;
    if (transport instanceof BleAdapter) {
      transport.onDrop = () => handleTransportError(new Error('The adapter disconnected.'));
    }
    setStatus(transport instanceof SimulatedAdapter ? 'Simulator' : 'Adapter connected', 'live');
    buildGaugeCards();
    $('#meta-source').textContent = state.sourceName;
    $('#meta-codes').textContent = 'not read';
    renderReport();
    setScreen('live');
    startPolling();
    toast('Connected. Reading live data...');
  } catch (err) {
    setStatus('Not connected');
    const message = err && err.message ? err.message : 'Could not connect.';
    noteOnce(message);
    toast(message);
  } finally {
    simButton.disabled = false;
    bleButton.disabled = false;
  }
}

async function disconnect() {
  stopPolling();
  const transport = state.session ? state.session.transport : null;
  state.session = null;
  state.endedAt = new Date();
  if (transport) {
    try {
      await transport.disconnect();
    } catch (err) {
      /* nothing to clean up */
    }
  }
  setStatus('Not connected');
  setScreen('connect');
  toast('Disconnected. The session stays in the report.');
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

function tickSessionClock() {
  if (!state.startedAt) return;
  const end = state.endedAt || new Date();
  const seconds = Math.max(0, Math.round((end - state.startedAt) / 1000));
  $('#meta-time').textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function wire() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => setScreen(tab.dataset.screen));
  });
  $('#btn-sim').addEventListener('click', () => connectWith(new SimulatedAdapter()));
  $('#btn-ble').addEventListener('click', () => connectWith(new BleAdapter()));
  $('#btn-scan').addEventListener('click', scanCodes);
  $('#btn-rescan').addEventListener('click', scanCodes);
  $('#btn-stop').addEventListener('click', disconnect);
  $('#btn-to-report').addEventListener('click', () => {
    renderReport();
    setScreen('report');
  });
  $('#btn-print').addEventListener('click', printReport);
  $('#btn-share').addEventListener('click', shareReport);
  $('#btn-download').addEventListener('click', downloadReport);

  if (!('bluetooth' in navigator)) {
    $('#btn-ble').disabled = true;
    $('#ble-note').innerHTML = 'This browser has no Bluetooth support. Use Chrome or Edge on Android for a real adapter, or use the simulator here.';
  }

  setInterval(tickSessionClock, 1000);
  buildGaugeCards();
  renderReport();
}

function wireInstallPrompt() {
  let deferred = null;
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferred = event;
    const button = $('#btn-install');
    button.hidden = false;
    button.addEventListener('click', async () => {
      button.hidden = true;
      deferred.prompt();
      await deferred.userChoice;
      deferred = null;
    }, { once: true });
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (!/^https?:$/.test(location.protocol)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {
      /* offline support is a bonus, not a requirement */
    });
  });
}

wire();
wireInstallPrompt();
registerServiceWorker();
