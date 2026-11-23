import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateManifest } from '../../src/phone-sync/manifest.mjs';

const hash = '0123456789abcdef0123456789abcdef01234567';
const resource = (version, role) => ({ version, role, sha1: hash, bytes: 42 });

test('manifest requires a complete, unambiguous original and current representation', () => {
  const photo = { kind: 'photo', hasAdjustments: false, resources: [resource('original', 'photo')], currentUsesOriginalRoles: ['photo'] };
  assert.deepEqual(validateManifest(photo), []);
  assert.ok(validateManifest({ ...photo, resources: [] }).includes('original_missing'));
  assert.ok(validateManifest({ ...photo, resources: [...photo.resources, ...photo.resources] }).includes('invalid_manifest'));
  assert.ok(validateManifest({ ...photo, resources: [resource('original', 'other')] }).includes('invalid_manifest'));
  assert.ok(validateManifest({ ...photo, resources: [{ ...photo.resources[0], bytes: 0 }] }).includes('invalid_manifest'));
  assert.ok(validateManifest({ ...photo, resources: [{ ...photo.resources[0], sha1: hash.toUpperCase() }] }).includes('invalid_manifest'));
  assert.ok(validateManifest({ ...photo, hasAdjustments: true, currentUsesOriginalRoles: [] }).includes('current_missing'));
});

test('live photo requires both halves and explicit current representation', () => {
  const live = { kind: 'live', hasAdjustments: true, resources: [resource('original', 'photo'), resource('original', 'video'), resource('current', 'photo')], currentUsesOriginalRoles: ['video'] };
  assert.deepEqual(validateManifest(live), []);
  assert.ok(validateManifest({ ...live, currentUsesOriginalRoles: [] }).includes('current_missing'));
  assert.ok(validateManifest({ ...live, resources: [resource('original', 'photo')] }).includes('original_missing'));
});
