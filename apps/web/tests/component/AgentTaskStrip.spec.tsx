import { expect, test } from '@playwright/experimental-ct-react';
import { AgentTaskStrip } from '../../src/components/AgentTaskStrip.js';

test('renders nothing when there are no tasks', async ({ mount, page }) => {
  await mount(<AgentTaskStrip tasks={[]} />);
  await expect(page.getByTestId('agent-task-strip')).toHaveCount(0);
});

test('shows count and segment bar for 2..10 tasks and expands with elapsed time', async ({ mount }) => {
  const component = await mount(
    <AgentTaskStrip
      tasks={[
        { step: 'Inspect files', status: 'completed', durationMs: 2400 },
        { step: 'Implement feature', status: 'inProgress' },
        { step: 'Run verification', status: 'pending' }
      ]}
    />
  );

  await expect(component.getByTestId('agent-task-count')).toHaveText('1/3');
  await expect(component.getByText('Implement feature')).toBeVisible();
  const segments = component.getByTestId('agent-task-segments');
  await expect(segments).toHaveAttribute('aria-hidden', 'true');
  await expect(segments.locator('> span')).toHaveCount(3);

  const toggle = component.getByRole('button', { name: /Tasks/ });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(component.getByText('Inspect files')).toBeVisible();
  await expect(component.getByText('2.4s')).toBeVisible();
  await expect(component.getByText('Run verification')).toBeVisible();
});

test('hides segment bar for 1 task or more than 10 tasks while keeping the count', async ({ mount }) => {
  const single = await mount(<AgentTaskStrip tasks={[{ step: 'Only step', status: 'inProgress' }]} />);
  await expect(single.getByTestId('agent-task-count')).toHaveText('0/1');
  await expect(single.getByTestId('agent-task-segments')).toHaveCount(0);
  await single.unmount();

  const eleven = Array.from({ length: 11 }, (_, idx) => ({
    step: `Step ${idx + 1}`,
    status: idx < 3 ? 'completed' as const : 'pending' as const
  }));
  const many = await mount(<AgentTaskStrip tasks={eleven} />);
  await expect(many.getByTestId('agent-task-count')).toHaveText('3/11');
  await expect(many.getByTestId('agent-task-segments')).toHaveCount(0);
});
