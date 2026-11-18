import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { freshModule } from './startup.mjs';

// TDD contract entry points. Missing production modules are explicit RED failures,
// not skipped tests and not fake implementations that make the contract pass.
export async function requirePlannedModule(path) {
  await requirePlannedFile(path);
  return freshModule(path);
}
export async function requirePlannedFile(path) {
  const exists = await access(path).then(() => true, () => false);
  assert.ok(exists, `尚未实现待测模块 ${path}；本用例定义下一步实现契约`);
}
