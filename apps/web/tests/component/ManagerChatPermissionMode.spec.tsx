import { test, expect } from '@playwright/experimental-ct-react';
import React from 'react';
import { ManagerChatSettingsSection } from '../../src/pages/SettingsPage.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';

// The global default reads an older server's missing mode as Supervised and
// posts only the permission mode the owner picks.
test('the default permission mode reads as supervised and saves full access', async ({ mount, page }) => {
  await page.routeWebSocket('**/ws*', (socket) => socket.close());
  await page.route('**/api/**', (route) => route.fulfill({ json: { backend_instances: [], models: [] } }));
  const posted: unknown[] = [];
  await page.route('**/api/manager-chat/settings', (route) => {
    if (route.request().method() === 'POST') {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true } });
    }
    // An older server omits permissionMode; the control must still read "supervised".
    return route.fulfill({
      json: {
        defaultBackend: 'codex',
        profileOverrides: {},
        availableBackends: [{ id: 'codex', displayName: 'Codex', implemented: true }],
        helperRoutes: [],
      },
    });
  });
  const component = await mount(<WebSocketProvider><ManagerChatSettingsSection configuredProfiles={[]} /></WebSocketProvider>);
  const control = component.getByRole('combobox', { name: 'Default permission mode' });
  await expect(control).toHaveValue('supervised');
  await expect(control).toHaveAccessibleDescription(/only the owner can raise it/);
  await control.selectOption('full-access');
  await expect.poll(() => posted).toEqual([{ permissionMode: 'full-access', policyRevision: 0 }]);
});

// After an upgrade from the old bypass setting the owner sees, once, that it
// is now Auto, and Codex limits are stated wherever a lower mode applies.
test('the old bypass setting shows a one-time Auto notice and the Codex limit', async ({ mount, page }) => {
  await page.routeWebSocket('**/ws*', (socket) => socket.close());
  await page.route('**/api/**', (route) => route.fulfill({ json: { backend_instances: [], models: [] } }));
  const posted: unknown[] = [];
  await page.route('**/api/manager-chat/settings', (route) => {
    if (route.request().method() === 'POST') {
      posted.push(route.request().postDataJSON());
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({
      json: {
        defaultBackend: 'codex', profileOverrides: {}, helperRoutes: [], availableBackends: [{ id: 'codex', displayName: 'Codex', implemented: true }],
        permissionMode: 'auto', projectPermissions: {}, policyRevision: 3, legacyBypassNotice: true
      },
    });
  });
  const component = await mount(<WebSocketProvider><ManagerChatSettingsSection configuredProfiles={[]} /></WebSocketProvider>);
  await expect(component.getByRole('status').filter({ hasText: 'is now the Auto mode' })).toBeVisible();
  await expect(component.getByRole('combobox', { name: 'Default permission mode' })).toHaveAccessibleDescription(/Codex edits files and runs sandboxed commands inside the worktree without asking/);
  await component.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => posted).toEqual([{ dismissLegacyBypassNotice: true }]);
});
