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
  await expect.poll(() => posted).toEqual([{ permissionMode: 'full-access' }]);
});
