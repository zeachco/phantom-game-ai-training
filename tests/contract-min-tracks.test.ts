/**
 * The circuit upload gate lives twice: the client (src/ai/serverSync.ts)
 * decides which submits are worth sending, the server
 * (server/src/acceptance.ts) decides which submits to accept. The two
 * constants must stay equal, or the client either sends submits the server
 * always rejects, or holds back submits the server would accept.
 */
import { expect, test } from 'bun:test';
import { MIN_CIRCUIT_TRACKS } from '../server/src/acceptance';
import { MIN_TRACKS } from '../src/ai/serverSync';

test('the client MIN_TRACKS gate matches the server MIN_CIRCUIT_TRACKS gate', () => {
  expect(MIN_TRACKS).toBe(MIN_CIRCUIT_TRACKS);
});
