import {
  mergeTaskListProgress,
  parseAcpPlanUpdate,
  parseToolCallTaskList,
  publicTaskItems
} from '@git-agent-harness/shared';

describe('taskList parser and progress tracker (#1403)', () => {
  test('parses Claude TodoWrite payloads into neutral items', () => {
    const items = parseToolCallTaskList('TodoWrite', {
      todos: [
        { content: 'Inspect auth middleware', status: 'completed' },
        { content: 'Add scoped token test', status: 'in_progress' },
        { content: 'Run full test suite', status: 'pending' }
      ]
    });
    expect(items).toEqual([
      { step: 'Inspect auth middleware', status: 'completed' },
      { step: 'Add scoped token test', status: 'inProgress' },
      { step: 'Run full test suite', status: 'pending' }
    ]);
  });

  test('parses Codex update_plan payloads into neutral items', () => {
    const items = parseToolCallTaskList('update_plan', {
      plan: [
        { step: 'Read controller runtime', status: 'completed' },
        { step: 'Bound notification cache', status: 'in_progress' }
      ]
    });
    expect(items).toEqual([
      { step: 'Read controller runtime', status: 'completed' },
      { step: 'Bound notification cache', status: 'inProgress' }
    ]);
  });

  test('parses ACP plan notifications and ignores unrelated tools', () => {
    expect(parseAcpPlanUpdate({
      entries: [
        { content: 'Step one', status: 'completed', priority: 'high' },
        { content: 'Step two', status: 'in_progress', priority: 'medium' }
      ]
    })).toEqual([
      { step: 'Step one', status: 'completed' },
      { step: 'Step two', status: 'inProgress' }
    ]);
    expect(parseToolCallTaskList('bash', { command: 'ls' })).toBeNull();
    expect(parseToolCallTaskList('TodoWrite', { todos: [] })).toBeNull();
  });

  test('tracks elapsed durationMs across inProgress -> completed transitions', () => {
    const t0 = mergeTaskListProgress([], [
      { step: 'Build', status: 'inProgress' },
      { step: 'Test', status: 'pending' }
    ], 1000);
    expect(t0[0].startedAt).toBe(1000);

    const t1 = mergeTaskListProgress(t0, [
      { step: 'Build', status: 'completed' },
      { step: 'Test', status: 'inProgress' }
    ], 4250);
    expect(publicTaskItems(t1)).toEqual([
      { step: 'Build', status: 'completed', durationMs: 3250 },
      { step: 'Test', status: 'inProgress' }
    ]);
  });
});
