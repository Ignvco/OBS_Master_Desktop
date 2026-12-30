import test from 'node:test';
import assert from 'node:assert/strict';
import { restoreSizeError, STATION_BYTES, CATALOG_BYTES } from '../utils/libraryCatalog.ts';

const exact = (bytes: number) => ({ text: 'á'.repeat((bytes - 12) / 2) + 'x' });

test('OM09C: measure UTF-8 bytes separately at both restore boundaries', () => {
  const station = exact(STATION_BYTES);
  const catalog = exact(CATALOG_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(station)), STATION_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(catalog)), CATALOG_BYTES);
  assert.equal(restoreSizeError(station, catalog), undefined);
  assert.match(restoreSizeError({text: station.text+'x'}, catalog)!, /estación/);
  assert.match(restoreSizeError(station, {text: catalog.text+'x'})!, /catálogo/);
});
