import { test, expect } from '@playwright/experimental-ct-react';
import React from 'react';
import type { ChatSessionSummary } from '@git-agent-harness/contracts';
import { PermissionModePicker } from '../../src/components/PermissionModePicker.js';

const session = {
  id: 's1', profile: 'gah', worktreePath: '/w', branch: 'b', backend: 'agy', model: null, reasoningEffort: null,
  permissionMode: null, title: null, createdAt: 0, lastActiveAt: 0, archivedAt: null, outcome: 'live', settledAt: null, settledReason: null
} satisfies ChatSessionSummary;

// A backend that cannot ask per tool says so, and modes above the project
// ceiling cannot be chosen.
test('the composer mode picker names backend limits and the project ceiling', async ({ mount, page }) => {
  await page.route('**/api/manager-chat/settings', (route) => route.fulfill({
    json: { defaultBackend: 'agy', profileOverrides: {}, availableBackends: [], helperRoutes: [], permissionMode: 'auto-edits', projectPermissions: { gah: { ceiling: 'auto' } } }
  }));
  const component = await mount(<PermissionModePicker profile="gah" session={session} remote={false} onChanged={() => undefined} />);
  const control = component.getByRole('combobox', { name: 'Permission mode' });
  await expect(control).toHaveValue('auto-edits');
  await expect(control).toHaveAccessibleDescription(/Agy cannot ask per tool/);
  await expect(control.locator('option[value="full-access"]')).toHaveAttribute('disabled', '');
});

test('a Codex chat labels every mode below full access as sandboxed, not asked', async ({ mount, page }) => {
  await page.route('**/api/manager-chat/settings', (route) => route.fulfill({
    json: { defaultBackend: 'codex', profileOverrides: {}, availableBackends: [], helperRoutes: [], permissionMode: 'supervised', projectPermissions: {} }
  }));
  const component = await mount(<PermissionModePicker profile="gah" session={{ ...session, backend: 'codex' }} remote={false} onChanged={() => undefined} />);
  const control = component.getByRole('combobox', { name: 'Permission mode' });
  await expect(control).toHaveAccessibleDescription(/Codex edits files and runs sandboxed commands inside the worktree without asking/);
  await expect(control.locator('option[value="supervised"]')).toHaveText(/Codex: sandboxed, not asked/);
  await expect(control.locator('option[value="full-access"]')).not.toHaveText(/Codex/);
});

test('a remote or policy-held Codex chat still states what Codex does unasked', async ({ mount, page }) => {
  await page.route('**/api/manager-chat/settings', (route) => route.fulfill({
    json: { defaultBackend: 'codex', profileOverrides: {}, availableBackends: [], helperRoutes: [], permissionMode: 'full-access', projectPermissions: {}, policyUnavailable: true }
  }));
  const component = await mount(<PermissionModePicker profile="gah" session={{ ...session, backend: 'codex' }} remote onChanged={() => undefined} />);
  const control = component.getByRole('combobox', { name: 'Permission mode' });
  await expect(control).toHaveAccessibleDescription(/runs Supervised.*Codex edits files and runs sandboxed commands inside the worktree without asking/);
});
