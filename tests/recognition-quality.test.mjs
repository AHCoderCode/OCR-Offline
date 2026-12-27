import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregatePlateReadings,
  calibrateLiveReadingConsensus,
  needsPlateRecovery,
  normalizePlateReading
} from '../src/anpr/recognition-quality.js';

test('normalizes plate text for comparison without changing displayed text', () => {
  assert.equal(normalizePlateReading('n44h pg'), 'N44HPG');
});

test('keeps repeated readings useful for candidate selection without reducing the model confidence', () => {
  const result = aggregatePlateReadings([
    { text: 'N44HPG', character_score: 0.84 },
    { text: 'N44HPG', character_score: 0.82 },
    { text: 'N44HPG', character_score: 0.86 },
    { text: 'N44HN44HH', character_score: 0.99 },
    { text: 'N44HN44HH', character_score: 0.98 },
    { text: '', character_score: null }
  ]);

  assert.equal(result.text, 'N44HPG');
  assert.equal(result.recognition_consensus, 0.5);
  assert.equal(result.character_score, result.raw_character_score);
  assert.ok(Math.abs(result.character_score - 0.84) < 1e-10);
  assert.deepEqual(result.alternative_texts, ['N44HN44HH']);
});

test('does not shrink a clear top candidate score because many alternatives were considered', () => {
  const result = aggregatePlateReadings([
    { text: 'N44HPG', character_score: 0.96 },
    { text: 'N44HPC', character_score: 0.91 },
    { text: 'N44HPO', character_score: 0.89 },
    { text: 'N44HP0', character_score: 0.88 },
    { text: 'N44HP8', character_score: 0.87 },
    { text: 'N44HPR', character_score: 0.86 },
    { text: 'N44HPS', character_score: 0.85 },
    { text: 'N44HPB', character_score: 0.84 },
    { text: 'N44HPD', character_score: 0.83 },
    { text: 'N44HPE', character_score: 0.82 }
  ]);

  assert.equal(result.text, 'N44HPG');
  assert.equal(result.character_score, 0.96);
  assert.equal(result.recognition_consensus, 0.1);
});

test('prefers a complete UK prefix registration over its truncated five-character prefix', () => {
  const result = aggregatePlateReadings([
    { text: 'N44HP', character_score: 0.91 },
    { text: 'N44HPG', character_score: 0.76 }
  ]);

  assert.equal(result.text, 'N44HPG');
  assert.equal(result.character_score, 0.76);
});

test('returns no confidence when every view is unreadable', () => {
  const result = aggregatePlateReadings([
    { text: '', character_score: null },
    { text: '', character_score: null }
  ]);

  assert.equal(result.text, '');
  assert.equal(result.character_score, null);
});

test('uses completeness to rank a full candidate without altering its model score', () => {
  const result = aggregatePlateReadings([
    { text: 'BKE', character_score: 0.91 },
    { text: 'BKE833', character_score: 0.74 }
  ]);

  assert.equal(result.text, 'BKE833');
  assert.equal(result.character_score, 0.74);
});


test('requests recovery for incomplete plate text', () => {
  assert.equal(needsPlateRecovery({ text: 'N44HP', character_score: 0.92 }), true);
});

test('skips recovery for a complete plate with a strong model score', () => {
  assert.equal(needsPlateRecovery({ text: 'N44HPG', character_score: 0.84 }), false);
});

test('requests recovery when a complete-looking plate has a weak model score', () => {
  assert.equal(needsPlateRecovery({ text: 'N44HPG', character_score: 0.60 }), true);
});


test('keeps a live-camera score only when independent image views agree', () => {
  const readings = [
    { text: 'BWC553', character_score: 0.96 },
    { text: 'BWC553', character_score: 0.93 }
  ];
  const aggregate = aggregatePlateReadings(readings);
  const calibrated = calibrateLiveReadingConsensus(readings, aggregate);

  assert.equal(calibrated.text, 'BWC553');
  assert.equal(calibrated.character_score, aggregate.character_score);
  assert.equal(calibrated.live_read_consensus, 1);
});

test('reduces a high live-camera score when image views disagree', () => {
  const readings = [
    { text: 'BWC553', character_score: 0.99 },
    { text: 'BWC553', character_score: 0.98 },
    { text: 'BWC558', character_score: 0.97 }
  ];
  const aggregate = aggregatePlateReadings(readings);
  const calibrated = calibrateLiveReadingConsensus(readings, aggregate);

  assert.equal(calibrated.text, 'BWC553');
  assert.ok(calibrated.character_score <= 0.72);
  assert.equal(calibrated.raw_character_score, aggregate.character_score);
  assert.ok(Math.abs(calibrated.live_read_consensus - 2 / 3) < 1e-10);
});

test('does not present a single high live-camera reading as confirmed', () => {
  const readings = [{ text: 'BWC553', character_score: 0.99 }];
  const aggregate = aggregatePlateReadings(readings);
  const calibrated = calibrateLiveReadingConsensus(readings, aggregate);

  assert.ok(calibrated.character_score <= 0.52);
  assert.equal(calibrated.live_read_consensus, 1);
});
