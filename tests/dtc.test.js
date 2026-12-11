import test from 'node:test';
import assert from 'node:assert/strict';

import { explain, worstSeverity, DTC_COUNT } from '../dtc.js';

test('the dictionary is not empty', () => {
  assert.ok(DTC_COUNT >= 80, `only ${DTC_COUNT} codes`);
});

test('a known code gets a real title, causes and actions', () => {
  const out = explain('P0301');
  assert.equal(out.known, true);
  assert.equal(out.severity, 'high');
  assert.match(out.title, /Cylinder 1 misfire/);
  assert.ok(out.causes.length >= 2);
  assert.ok(out.actions.length >= 1);
});

test('lower case and stray spaces still match', () => {
  assert.equal(explain(' p0420 ').known, true);
});

test('every standard system letter is understood', () => {
  assert.match(explain('P0133').system, /Powertrain/);
  assert.match(explain('C0035').system, /Chassis/);
  assert.match(explain('B0001').system, /Body/);
  assert.match(explain('U0100').system, /Network/);
});

test('an unknown but valid code is explained honestly', () => {
  const out = explain('P2A00');
  assert.equal(out.known, false);
  assert.equal(out.valid, true);
  assert.match(out.title, /Manufacturer-specific/);
  assert.ok(out.causes.length >= 1);
  assert.ok(out.actions.length >= 1);
});

test('an unknown code still gets a severity from its family', () => {
  assert.equal(explain('P0309').severity, 'high');
  assert.equal(explain('U0199').severity, 'high');
});

test('junk input does not throw and is marked invalid', () => {
  for (const bad of ['', 'hello', null, undefined, 'P13', 'X0001']) {
    const out = explain(bad);
    assert.equal(out.valid, false);
    assert.ok(out.title.length > 0);
  }
});

test('worstSeverity picks the most serious code', () => {
  const set = [explain('P0442'), explain('P0301'), explain('P0524')];
  assert.equal(worstSeverity(set), 'critical');
  assert.equal(worstSeverity([]), null);
});
