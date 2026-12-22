import test from 'node:test';
import assert from 'node:assert/strict';
import { decodePlateCandidates } from '../src/anpr/sequence-decoder.js';

const alphabet = ['N', '4', 'H', 'P', 'G', '_'];

function rowFor(character, confidence, alternateCharacter, alternateConfidence) {
  const row = new Float64Array(alphabet.length);
  row.fill(0.001);
  row[alphabet.indexOf(character)] = confidence;
  if (alternateCharacter) row[alphabet.indexOf(alternateCharacter)] = alternateConfidence;
  const total = row.reduce((sum, value) => sum + value, 0);
  return Array.from(row, (value) => value / total);
}

test('keeps a plausible trailing character candidate when padding has the highest score', () => {
  const rows = [
    rowFor('N', .94),
    rowFor('4', .93),
    rowFor('4', .92),
    rowFor('H', .90),
    rowFor('P', .89),
    rowFor('_', .51, 'G', .43)
  ];
  const candidates = decodePlateCandidates(rows, alphabet, '_', 16);
  assert.ok(candidates.some((candidate) => candidate.text === 'N44HPG'));
  assert.ok(candidates.some((candidate) => candidate.text === 'N44HP'));
});

test('does not append letters after a model padding position', () => {
  const rows = [
    rowFor('N', .95),
    rowFor('4', .94),
    rowFor('4', .93),
    rowFor('H', .92),
    rowFor('P', .91),
    rowFor('_', .90, 'G', .08),
    rowFor('G', .95)
  ];
  const candidates = decodePlateCandidates(rows, alphabet, '_', 16);
  assert.equal(candidates.some((candidate) => candidate.text === 'N44HPG'), false);
});


test('does not count the end padding token as a plate character confidence penalty', () => {
  const rows = [
    rowFor('N', .92),
    rowFor('4', .91),
    rowFor('4', .90),
    rowFor('H', .89),
    rowFor('P', .88),
    rowFor('G', .87),
    rowFor('_', .99)
  ];
  const candidates = decodePlateCandidates(rows, alphabet, '_', 16);
  const result = candidates.find((candidate) => candidate.text === 'N44HPG');
  assert.ok(result);
  assert.ok(result.character_score > .86);
});
