import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ERRORS,
  normalizeReply,
  parseHexLine,
  parseReply,
  parsePidReply,
  parseSupportedPids,
  parseMonitorStatus,
  parseDtcReply,
  decodeDtc,
  buildPidCommand,
  errorText,
} from '../elm327.js';

test('strips the command echo, blank lines and the prompt', () => {
  const lines = normalizeReply('010C\r41 0C 1A F8\r\r>', '010C');
  assert.deepEqual(lines, ['41 0C 1A F8']);
});

test('strips an echo even when the adapter adds spaces or lower case', () => {
  assert.deepEqual(normalizeReply('01 0c\r41 0C 1A F8\r>', '010C'), ['41 0C 1A F8']);
});

test('SEARCHING... glued to the first data line is removed', () => {
  const reply = parseReply('SEARCHING...41 0C 1A F8\r\r>', '010C');
  assert.equal(reply.status, 'OK');
  assert.deepEqual(reply.bytes, [0x41, 0x0c, 0x1a, 0xf8]);
});

test('SEARCHING... on its own line is ignored', () => {
  const reply = parseReply('010C\rSEARCHING...\r41 0C 1A F8\r>', '010C');
  assert.equal(reply.status, 'OK');
  assert.deepEqual(reply.bytes, [0x41, 0x0c, 0x1a, 0xf8]);
});

test('NO DATA is reported, not parsed as bytes', () => {
  const reply = parseReply('010C\rNO DATA\r>', '010C');
  assert.equal(reply.status, ERRORS.NO_DATA);
  assert.deepEqual(reply.bytes, []);
});

test('UNABLE TO CONNECT is reported', () => {
  assert.equal(parseReply('UNABLE TO CONNECT\r>', '0100').status, ERRORS.UNABLE_TO_CONNECT);
});

test('CAN ERROR and BUFFER FULL are reported', () => {
  assert.equal(parseReply('CAN ERROR\r>', '0100').status, ERRORS.BUS_ERROR);
  assert.equal(parseReply('BUFFER FULL\r>', '0100').status, ERRORS.ADAPTER_ERROR);
});

test('a question mark is an adapter error', () => {
  assert.equal(parseReply('?\r>', '010C').status, ERRORS.ADAPTER_ERROR);
});

test('a negative response keeps the service and code', () => {
  const reply = parseReply('7F 01 12\r>', '010C');
  assert.equal(reply.status, ERRORS.NEGATIVE_RESPONSE);
  assert.equal(reply.service, 0x01);
  assert.equal(reply.code, 0x12);
});

test('malformed hex is reported instead of throwing', () => {
  assert.equal(parseReply('41 0C ZZ F8\r>', '010C').status, ERRORS.MALFORMED);
  assert.equal(parseReply('41 0C 1\r>', '010C').status, ERRORS.MALFORMED);
});

test('an empty reply is EMPTY', () => {
  assert.equal(parseReply('', '010C').status, ERRORS.EMPTY);
  assert.equal(parseReply('\r\r>', '010C').status, ERRORS.EMPTY);
});

test('parseHexLine handles frame indexes, spacing and case', () => {
  assert.deepEqual(parseHexLine('0: 41 0C 1A F8'), [0x41, 0x0c, 0x1a, 0xf8]);
  assert.deepEqual(parseHexLine('1:0a0b'), [0x0a, 0x0b]);
  assert.deepEqual(parseHexLine('   '), []);
  assert.equal(parseHexLine('41 0C 1A F'), null);
});

test('RPM decodes from two bytes', () => {
  const out = parsePidReply(0x0c, '010C\r41 0C 1A F8\r>', '010C');
  assert.equal(out.ok, true);
  assert.equal(out.value, 1726);
  assert.equal(out.unit, 'rpm');
  assert.equal(out.label, 'Engine speed');
});

test('data bytes split across two lines still decode', () => {
  const out = parsePidReply(0x0c, '41 0C\r1A F8\r>', '010C');
  assert.equal(out.ok, true);
  assert.equal(out.value, 1726);
});

test('coolant, intake and oil temperature use the -40 offset', () => {
  assert.equal(parsePidReply(0x05, '41 05 7B', '0105').value, 83);
  assert.equal(parsePidReply(0x0f, '41 0F 50', '010F').value, 40);
  assert.equal(parsePidReply(0x5c, '41 5C 64', '015C').value, 60);
});

test('speed is one byte in km/h', () => {
  const out = parsePidReply(0x0d, '41 0D 3C', '010D');
  assert.equal(out.value, 60);
  assert.equal(out.unit, 'km/h');
});

test('throttle position is scaled over 255', () => {
  assert.equal(parsePidReply(0x11, '41 11 FF', '0111').value, 100);
  assert.equal(parsePidReply(0x11, '41 11 00', '0111').value, 0);
  assert.equal(parsePidReply(0x11, '41 11 80', '0111').value, 50.2);
});

test('battery voltage is millivolts over 1000', () => {
  const out = parsePidReply(0x42, '41 42 36 B0', '0142');
  assert.equal(out.value, 14);
  assert.equal(out.unit, 'V');
});

test('a short reply is SHORT_REPLY, not a wrong number', () => {
  assert.equal(parsePidReply(0x0c, '41 0C 1A', '010C').error, ERRORS.SHORT_REPLY);
});

test('a PID the app has no decoder for is UNSUPPORTED', () => {
  assert.equal(parsePidReply(0x99, '41 99 00 00', '0199').error, ERRORS.UNSUPPORTED);
});

test('a reply for a different PID is MALFORMED', () => {
  assert.equal(parsePidReply(0x0c, '41 0D 3C', '010C').error, ERRORS.MALFORMED);
});

test('NO DATA on a live PID comes back as an error, not a value', () => {
  const out = parsePidReply(0x0f, 'NO DATA\r>', '010F');
  assert.equal(out.ok, false);
  assert.equal(out.error, ERRORS.NO_DATA);
});

test('supported PIDs are read from the bitmap', () => {
  const out = parseSupportedPids('0100\r41 00 BE 1F A8 13\r>', '0100');
  assert.equal(out.ok, true);
  assert.deepEqual(out.pids, [1, 3, 4, 5, 6, 7, 12, 13, 14, 15, 16, 17, 19, 21, 28, 31, 32]);
});

test('monitor status gives the MIL light and the code count', () => {
  const out = parseMonitorStatus('41 01 83 07 65 04', '0101');
  assert.equal(out.ok, true);
  assert.equal(out.milOn, true);
  assert.equal(out.dtcCount, 3);
});

test('DTC bytes decode to the standard code shape', () => {
  assert.equal(decodeDtc(0x01, 0x33), 'P0133');
  assert.equal(decodeDtc(0x04, 0x20), 'P0420');
  assert.equal(decodeDtc(0xc1, 0x00), 'U0100');
  assert.equal(decodeDtc(0x80, 0x01), 'B0001');
  assert.equal(decodeDtc(0x40, 0x35), 'C0035');
});

test('stored codes decode, padding and duplicates are dropped', () => {
  const out = parseDtcReply('03\r43 01 33 04 20 00 00 00\r>', '03', 3);
  assert.equal(out.ok, true);
  assert.deepEqual(out.codes, ['P0133', 'P0420']);
});

test('pending and permanent code replies use their own service byte', () => {
  assert.deepEqual(parseDtcReply('47 03 01 00 00 00', '07', 7).codes, ['P0301']);
  assert.deepEqual(parseDtcReply('4A 00 00', '0A', 0x0a).codes, []);
});

test('a multi-frame DTC reply is joined before decoding', () => {
  const raw = '0: 43 01 33\n1: 04 20 00 00\n>';
  assert.deepEqual(parseDtcReply(raw, '03', 3).codes, ['P0133', 'P0420']);
});

test('an odd number of data bytes does not throw', () => {
  const out = parseDtcReply('43 01 33 04', '03', 3);
  assert.equal(out.ok, true);
  assert.deepEqual(out.codes, ['P0133']);
});

test('NO DATA on a code request means no codes, not a failure', () => {
  const out = parseDtcReply('NO DATA\r>', '03', 3);
  assert.equal(out.ok, true);
  assert.deepEqual(out.codes, []);
});

test('a bus error on a code request is a failure', () => {
  const out = parseDtcReply('CAN ERROR\r>', '03', 3);
  assert.equal(out.ok, false);
  assert.equal(out.error, ERRORS.BUS_ERROR);
});

test('buildPidCommand pads the PID to two hex digits', () => {
  assert.equal(buildPidCommand(0x0c), '010C');
  assert.equal(buildPidCommand(5), '0105');
});

test('every error code has plain text', () => {
  for (const code of Object.values(ERRORS)) {
    assert.equal(typeof errorText(code), 'string');
    assert.ok(errorText(code).length > 10, `${code} needs text`);
  }
});

test('normalizeReply rejects non-strings', () => {
  assert.throws(() => normalizeReply(null), TypeError);
});
