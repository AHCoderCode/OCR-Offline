import test from 'node:test';
import assert from 'node:assert/strict';
import { buildOfficialExciseLookupUrl } from '../src/official-excise.js';

test('builds the official Sindh Excise lookup URL with a plate prefilled', () => {
  assert.equal(
    buildOfficialExciseLookupUrl(' abc-123 '),
    'https://www.excise.gos.pk/online-services/vehicle-verification?regno=ABC-123'
  );
});

test('removes unsupported characters without changing the plate letters and digits', () => {
  assert.equal(
    buildOfficialExciseLookupUrl('ab c/123#'),
    'https://www.excise.gos.pk/online-services/vehicle-verification?regno=ABC123'
  );
});

test('does not create an official lookup URL for an empty plate', () => {
  assert.equal(buildOfficialExciseLookupUrl('---'), null);
  assert.equal(buildOfficialExciseLookupUrl('  '), null);
});
