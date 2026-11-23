// Validates the client representation, not ownership or server-side receipts.
// Successful shape validation is never sufficient to mark a backup safe.
export function validateManifest(manifest) {
  const errors = new Set();
  const invalid = () => errors.add('invalid_manifest');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return ['invalid_manifest'];
  const { kind, hasAdjustments, resources, currentUsesOriginalRoles } = manifest;
  const roles = kind === 'photo' ? ['photo'] : kind === 'video' ? ['video'] : kind === 'live' ? ['photo', 'video'] : null;
  if (!roles || typeof hasAdjustments !== 'boolean' || !Array.isArray(resources) || !Array.isArray(currentUsesOriginalRoles)) return ['invalid_manifest'];
  const seen = new Set();
  for (const r of resources) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || !['original', 'current'].includes(r.version) || !roles.includes(r.role) || typeof r.sha1 !== 'string' || !/^[0-9a-f]{40}$/.test(r.sha1) || !Number.isSafeInteger(r.bytes) || r.bytes <= 0 || Object.keys(r).some((key) => !['version', 'role', 'sha1', 'bytes'].includes(key))) {
      invalid();
      continue;
    }
    const key = `${r.version}:${r.role}`;
    if (seen.has(key)) invalid();
    seen.add(key);
  }
  const reused = new Set();
  for (const role of currentUsesOriginalRoles) {
    if (!roles.includes(role) || reused.has(role)) invalid();
    reused.add(role);
  }
  for (const role of roles) {
    if (!seen.has(`original:${role}`)) errors.add('original_missing');
    if (!seen.has(`current:${role}`) && !reused.has(role)) errors.add('current_missing');
    if (seen.has(`current:${role}`) && reused.has(role)) invalid();
    if (reused.has(role) && !seen.has(`original:${role}`)) errors.add('original_missing');
    if (!hasAdjustments && (!reused.has(role) || seen.has(`current:${role}`))) invalid();
  }
  if (Object.keys(manifest).some((key) => !['kind', 'hasAdjustments', 'resources', 'currentUsesOriginalRoles'].includes(key))) invalid();
  return [...errors];
}
