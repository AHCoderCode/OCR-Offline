import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregatePlateReadings, normalizePlateReading } from '../src/anpr/recognition-quality.js';

test('normalizes plate text for comparison without changing the displayed candidate', () => {
  assert.equal(normalizePlateReading('n44h pg'), 'N44HPG');
});

test('prefers a repeated reading over a single high-scoring disagreement', () => {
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
  assert.ok(result.character_score < result.raw_character_score);
  assert.deepEqual(result.alternative_texts, ['N44HN44HH']);
});

test('penalizes a confident but unsupported one-off result', () => {
  const result = aggregatePlateReadings([
    { text: 'N44HN44HH', character_score: 0.99 },
    { text: '', character_score: null },
    { text: '', character_score: null },
    { text: '', character_score: null },
    { text: '', character_score: null },
    { text: '', character_score: null }
  ]);

  assert.equal(result.text, 'N44HN44HH');
  assert.ok(result.character_score < 0.5);
});

test('returns no confidence when every view is unreadable', () => {
  const result = aggregatePlateReadings([
    { text: '', character_score: null },
    { text: '', character_score: null }
  ]);

  assert.equal(result.text, '');
  assert.equal(result.character_score, null);
});

test('does not inflate reliability when only one of many variants agrees', () => {
  const result = aggregatePlateReadings([
    { text: 'ABC123', character_score: 0.99 },
    { text: 'ABC128', character_score: 0.90 },
    { text: 'ABC12B', character_score: 0.88 },
    { text: 'ABC128', character_score: 0.90 },
    { text: 'ABCI23', character_score: 0.89 },
    { text: 'ABC12S', character_score: 0.87 }
  ]);

  assert.equal(result.text, 'ABC128');
  assert.ok(result.character_score < 0.7);
});


test('reduces reliability for a short partial reading even when its model score is high', () => {
  const result = aggregatePlateReadings([
    { text: 'BKE', character_score: 0.91 },
    { text: 'BKE', character_score: 0.91 }
  ]);

  assert.equal(result.text, 'BKE');
  assert.ok(result.character_score < 0.6);
});

test('prefers a fuller candidate over a short partial with a similar model score', () => {
  const result = aggregatePlateReadings([
    { text: 'BKE', character_score: 0.91 },
    { text: 'BKE833', character_score: 0.74 }
  ]);

  assert.equal(result.text, 'BKE833');
});
