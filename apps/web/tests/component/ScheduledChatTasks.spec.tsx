import { test, expect } from '@playwright/experimental-ct-react';
import React from 'react';
import type { ScheduledChatTask } from '@git-agent-harness/contracts';
import { ScheduledChatTasksSection } from '../../src/components/ScheduledChatTasksSection.js';
import { WebSocketProvider } from '../../src/ws/WebSocketContext.js';

const task = (outcome: 'running' | 'succeeded'): ScheduledChatTask => ({
  id: 'task-1', name: 'Nightly triage', prompt: 'Summarise.', profile: 'fixture', backend: 'claude', model: null, nodeId: null,
  schedule: { kind: 'daily', time: '09:00', timeZone: 'UTC' }, target: { kind: 'new' }, enabled: true,
  createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z', nextRunAt: '2026-12-08T09:00:00Z', retryAt: null, suspendedReason: null,
  consecutiveFailures: 0, chats: [],
  runs: [{ id: 'run-1', startedAt: '2026-12-07T09:00:00Z', finishedAt: outcome === 'running' ? null : '2026-12-07T09:05:00Z', outcome, sessionId: 'chat-1', error: null }]
});

test('the list refreshes a finished run on its own and says permission requests always wait', async ({ mount, page }) => {
  await page.clock.install();
  await page.routeWebSocket('**/ws*', (socket) => socket.close());
  await page.route('**/api/**', (route) => route.fulfill({ json: { nodes: [], sessions: [] } }));
  await page.route('**/api/projects', (route) => route.fulfill({ json: [
    { name: 'remote', display_name: 'Worker project', node_id: 'worker', chat_profile: 'gah-node:worker:remote' }
  ] }));
  await page.route('**/api/scheduled-chat-tasks/task-1/run', route => route.fulfill({
    status: 409, json: { error: 'scheduled_task_too_soon', message: 'Wait before running again.' }
  }));
  let outcome: 'running' | 'succeeded' = 'running';
  let overlapped = false;
  await page.route('**/api/scheduled-chat-tasks', (route) => {
    const current = task(outcome);
    if (overlapped) current.runs.unshift({
      id: 'run-2', startedAt: '2026-12-07T09:01:00Z', finishedAt: '2026-12-07T09:01:00Z',
      outcome: 'skipped', sessionId: null, error: 'The previous run had not finished.'
    });
    return route.fulfill({ json: {
      tasks: [current], quarantined: 0, unavailable: null,
      limits: { maxTasks: 50, minIntervalMinutes: 5, minNewChatIntervalMinutes: 60, backends: ['claude'] }
    } });
  });
  const component = await mount(<WebSocketProvider><ScheduledChatTasksSection configuredProfiles={[{ name: 'fixture', display_name: 'Fixture' } as never]} /></WebSocketProvider>);
  await expect(component.getByText('running', { exact: true })).toBeVisible();
  await expect(component.getByText(/Every permission request in a scheduled run waits for you/)).toBeVisible();
  overlapped = true;
  await page.clock.fastForward(15_000);
  await expect(component.getByText('skipped', { exact: true })).toBeVisible();
  await expect(component.getByRole('button', { name: 'Run now' })).toBeDisabled();
  await expect(component.getByText('running', { exact: true })).toBeVisible();
  overlapped = false;
  outcome = 'succeeded';
  await page.clock.fastForward(15_000);
  await expect(component.getByText('succeeded', { exact: true })).toBeVisible();
  await component.getByRole('button', { name: 'Run now' }).click();
  await page.clock.fastForward(15_000);
  await expect(component.getByRole('alert')).toHaveText('Wait before running again.');
  await component.getByRole('button', { name: 'New scheduled prompt' }).click();
  await component.getByRole('combobox', { name: 'Project', exact: true }).selectOption('gah-node:worker:remote');
  await expect(component.getByRole('combobox', { name: 'Project', exact: true })).toHaveValue('gah-node:worker:remote');
  await expect(component.getByText(/unattended tool use/i)).toHaveCount(0);
});
