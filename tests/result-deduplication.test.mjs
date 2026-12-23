import test from 'node:test';
import assert from 'node:assert/strict';
import { deduplicatePlateResults } from '../src/anpr/result-deduplication.js';

const plate = (text, box, detection_score = 0.8) => ({
  text, box, detection_score, character_score: 0.9
});

test('removes overlapping duplicate detections of one physical plate', () => {
  const results = deduplicatePlateResults([
    plate('BGG660', { x1: 10, y1: 10, x2: 210, y2: 70 }, 0.8),
    plate('BGG660', { x1: 18, y1: 13, x2: 205, y2: 68 }, 0.9)
  ]);
  assert.equal(results.length, 1);
  assert.equal(results[0].detection_score, 0.9);
});

test('removes nearby duplicate readings with the same normalized registration', () => {
  const results = deduplicatePlateResults([
    plate('BGG 660', { x1: 10, y1: 10, x2: 210, y2: 70 }),
    plate('BGG660', { x1: 24, y1: 14, x2: 215, y2: 72 })
  ]);
  assert.equal(results.length, 1);
});

test('keeps the better complete registration when duplicate boxes overlap', () => {
  const results = deduplicatePlateResults([
    { ...plate('N44HP', { x1: 10, y1: 10, x2: 210, y2: 70 }, 0.99), character_score: 0.89 },
    { ...plate('N44HPG', { x1: 14, y1: 12, x2: 212, y2: 72 }, 0.60), character_score: 0.76 }
  ]);

  assert.equal(results.length, 1);
  assert.equal(results[0].text, 'N44HPG');
});

test('keeps separate plates even when their text is identical', () => {
  const results = deduplicatePlateResults([
    plate('BGG660', { x1: 10, y1: 10, x2: 210, y2: 70 }),
    plate('BGG660', { x1: 300, y1: 10, x2: 500, y2: 70 })
  ]);
  assert.equal(results.length, 2);
});

test('keeps different registrations on separate plates', () => {
  const results = deduplicatePlateResults([
    plate('N44HPG', { x1: 10, y1: 10, x2: 210, y2: 70 }),
    plate('BGG660', { x1: 300, y1: 10, x2: 500, y2: 70 })
  ]);
  assert.equal(results.length, 2);
});
