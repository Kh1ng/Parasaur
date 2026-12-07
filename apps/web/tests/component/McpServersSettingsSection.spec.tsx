import React from 'react';
import { expect, test } from '@playwright/experimental-ct-react';
import { McpServersSettingsSection } from '../../src/components/McpServersSettingsSection.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';

test('removing a secret argument keeps the original slot of the remaining secret', async ({ mount, page }) => {
  const server = {
    name: 'files', enabled: true, unsupported: {}, projectOverrides: [],
    transport: {
      type: 'stdio', command: 'mcp-files', cwd: null, env: [],
      args: [{ value: null, secret: true }, { value: null, secret: true }]
    }
  };
  await page.routeWebSocket('**/ws*', socket => socket.close());
  await page.route('**/api/mcp-servers', route => route.fulfill({ json: { servers: [server] } }));
  await page.route('**/api/mcp-servers/detected', route => route.fulfill({ json: { servers: [], unavailable: [] } }));
  await page.route('**/api/mcp-servers/files', route => route.fulfill({ json: { servers: [server] } }));

  const component = await mount(<WebSocketProvider><McpServersSettingsSection configuredProfiles={[]} /></WebSocketProvider>);
  await component.getByRole('button', { name: 'Edit files' }).click();
  await component.getByRole('button', { name: 'Remove Arguments 1' }).click();
  const saved = page.waitForRequest(request => request.method() === 'PUT' && request.url().endsWith('/api/mcp-servers/files'));
  await component.getByRole('button', { name: 'Save server' }).click();
  expect((await saved).postDataJSON().transport.args).toEqual([{ value: null, secret: true, previousIndex: 1 }]);
});
