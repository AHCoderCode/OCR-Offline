import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizePlateNumber,
  normalizeVehicleLookupResponse
} from '../src/vehicle-registry.js';

test('normalizes plate numbers consistently for persistent lookups', () => {
  assert.equal(normalizePlateNumber('abc-123 45'), 'ABC12345');
  assert.equal(normalizePlateNumber('  kx 009 '), 'KX009');
});

test('accepts a complete registered vehicle result', () => {
  assert.deepEqual(
    normalizeVehicleLookupResponse({
      databaseStatus: 'EXISTS',
      registered: true,
      make: ' Toyota ',
      model: ' Corolla '
    }, '2026-12-25T12:00:00.000Z'),
    {
      databaseStatus: 'EXISTS',
      registrationStatus: 'REGISTERED',
      make: 'Toyota',
      model: 'Corolla',
      checkedAt: '2026-12-25T12:00:00.000Z'
    }
  );
});

test('accepts a complete not-found response without treating an outage as not-found', () => {
  const result = normalizeVehicleLookupResponse(
    { databaseStatus: 'NOT_FOUND' },
    '2026-12-25T12:00:00.000Z'
  );
  assert.equal(result.databaseStatus, 'NOT_FOUND');
  assert.equal(result.registrationStatus, 'UNVERIFIED');
});

test('rejects incomplete and unknown lookup responses', () => {
  assert.equal(normalizeVehicleLookupResponse({ databaseStatus: 'EXISTS', registered: true, make: 'Toyota' }), null);
  assert.equal(normalizeVehicleLookupResponse({ databaseStatus: 'UNAVAILABLE' }), null);
  assert.equal(normalizeVehicleLookupResponse(null), null);
});
