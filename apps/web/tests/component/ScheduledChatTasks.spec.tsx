import { test, expect } from '@playwright/experimental-ct-react';
import React from 'react';
import type { ScheduledChatTask } from '@git-agent-harness/contracts';
import { ScheduledChatTasksSection } from '../../src/components/ScheduledChatTasksSection.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';

const task = (outcome: 'running' | 'succeeded'): ScheduledChatTask => ({
  id: 'task-1', name: 'Nightly triage', prompt: 'Summarise.', profile: 'fixture', backend: 'claude', model: null, nodeId: null,
  schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' }, target: { kind: 'new' }, enabled: true, allowUnattendedTools: true,
  createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', nextRunAt: '2026-12-08T09:00:00Z', suspendedReason: null,
  consecutiveFailures: 0, chats: [], chatSeq: null,
  runs: [{ id: 'run-1', startedAt: '2026-12-07T09:00:00Z', finishedAt: outcome === 'running' ? null : '2026-12-07T09:05:00Z', outcome, sessionId: 'chat-1', error: null }]
});

test('the list refreshes a finished run on its own, and unattended tool use is off by default and labelled', async ({ mount, page }) => {
  await page.clock.install();
  await page.routeWebSocket('**/ws*', (socket) => socket.close());
  await page.route('**/api/**', (route) => route.fulfill({ json: { nodes: [], sessions: [] } }));
  let outcome: 'running' | 'succeeded' = 'running';
  await page.route('**/api/scheduled-chat-tasks', (route) => route.fulfill({ json: {
    tasks: [task(outcome)], quarantined: 0, unavailable: null,
    limits: { maxTasks: 50, minIntervalMinutes: 5, minNewChatIntervalMinutes: 60, backends: ['claude'] }
  } }));
  const component = await mount(<WebSocketProvider><ScheduledChatTasksSection configuredProfiles={[{ name: 'fixture', display_name: 'Fixture' } as never]} /></WebSocketProvider>);
  await expect(component.getByText('running', { exact: true })).toBeVisible();
  await expect(component.getByText('Unattended tool use', { exact: true })).toBeVisible();
  outcome = 'succeeded';
  await page.clock.fastForward(15_000);
  await expect(component.getByText('succeeded', { exact: true })).toBeVisible();
  await component.getByRole('button', { name: 'New scheduled prompt' }).click();
  await expect(component.getByRole('checkbox', { name: /Allow unattended tool use/ })).not.toBeChecked();
});
