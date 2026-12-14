import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatSessionEvent } from '@git-agent-harness/contracts';
import {
  frameApprovePlanPrompt,
  framePlanModePrompt,
  isPlanModeReadOnlyTool,
  mergeTaskListProgress,
  parseAcpPlanUpdate,
  parseToolCallTaskList,
  publicTaskItems
} from '@git-agent-harness/shared';
import { foldEvents } from './sessionLog.js';

describe('Plan mode and agent task-list folding (#1403)', () => {
  it('folds task/list events and interactionMode into ChatSessionView', () => {
    const events: ChatSessionEvent[] = [
      { type: 'turn/start', seq: 1, turn: 1, timestamp: 100 },
      { type: 'user/message', seq: 2, turn: 1, text: 'Draft a plan', source: 'prompt', interactionMode: 'plan', timestamp: 101 },
      {
        type: 'task/list',
        seq: 3,
        turn: 1,
        tasks: [
          { step: 'Inspect files', status: 'inProgress' },
          { step: 'Write plan', status: 'pending' }
        ],
        timestamp: 102
      },
      {
        type: 'task/list',
        seq: 4,
        turn: 1,
        tasks: [
          { step: 'Inspect files', status: 'completed', durationMs: 250 },
          { step: 'Write plan', status: 'completed', durationMs: 180 }
        ],
        timestamp: 103
      },
      {
        type: 'assistant/message',
        seq: 5,
        turn: 1,
        text: '1. Inspect files\n2. Implement feature',
        backend: 'codex',
        model: 'gpt-5.3-codex',
        usage: null,
        interactionMode: 'plan',
        timestamp: 104
      },
      { type: 'turn/end', seq: 6, turn: 1, reason: { kind: 'complete' }, timestamp: 105 }
    ];

    const view = foldEvents(events);
    assert.equal(view.turns.length, 2);
    assert.equal(view.turns[0].interactionMode, 'plan');
    assert.equal(view.turns[1].interactionMode, 'plan');
    assert.deepEqual(view.tasks, [
      { step: 'Inspect files', status: 'completed', durationMs: 250 },
      { step: 'Write plan', status: 'completed', durationMs: 180 }
    ]);
  });

  it('hides rewound task/list snapshots when rewinding past that turn', () => {
    const events: ChatSessionEvent[] = [
      { type: 'turn/start', seq: 1, turn: 1, timestamp: 100 },
      { type: 'user/message', seq: 2, turn: 1, text: 'First', source: 'prompt', timestamp: 101 },
      { type: 'task/list', seq: 3, turn: 1, tasks: [{ step: 'Old step', status: 'completed' }], timestamp: 102 },
      { type: 'turn/end', seq: 4, turn: 1, reason: { kind: 'complete' }, timestamp: 103 },
      { type: 'session/rewind', seq: 5, turn: 0, fromTurn: 1, timestamp: 104 }
    ];
    const view = foldEvents(events);
    assert.equal(view.tasks, undefined);
  });

  it('enforces strict read-only tool classification in Plan mode', () => {
    assert.equal(isPlanModeReadOnlyTool('read', 'Read file'), true);
    assert.equal(isPlanModeReadOnlyTool('search', 'Grep'), true);
    assert.equal(isPlanModeReadOnlyTool(null, 'TodoWrite'), true);
    assert.equal(isPlanModeReadOnlyTool('edit', 'Edit file'), false);
    assert.equal(isPlanModeReadOnlyTool('execute', 'Run shell command'), false);
    assert.equal(isPlanModeReadOnlyTool(null, 'bash'), false);
  });

  it('frames plan prompts and approval prompts cleanly', () => {
    const planPrompt = framePlanModePrompt('Refactor router');
    assert.match(planPrompt, /PLAN MODE — READ-ONLY/);
    assert.match(planPrompt, /Refactor router/);

    const approve = frameApprovePlanPrompt('1. Update router\n2. Add test');
    assert.match(approve, /plan is approved/i);
    assert.match(approve, /Update router/);
  });

  it('parses Claude TodoWrite, Codex update_plan, and ACP plan updates and tracks elapsed duration', () => {
    const fromAcp = parseAcpPlanUpdate({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Analyze schema', status: 'in_progress' },
        { content: 'Run tests', status: 'pending' }
      ]
    });
    assert.ok(fromAcp);
    const t1 = mergeTaskListProgress([], fromAcp, 1000);
    assert.equal(t1[0].status, 'inProgress');

    const fromTodo = parseToolCallTaskList('TodoWrite', {
      todos: [
        { content: 'Analyze schema', status: 'completed' },
        { content: 'Run tests', status: 'in_progress' }
      ]
    });
    assert.ok(fromTodo);
    const t2 = mergeTaskListProgress(t1, fromTodo, 2500);
    assert.deepEqual(publicTaskItems(t2), [
      { step: 'Analyze schema', status: 'completed', durationMs: 1500 },
      { step: 'Run tests', status: 'inProgress' }
    ]);

    const fromCodex = parseToolCallTaskList('update_plan', {
      plan: [
        { step: 'Analyze schema', status: 'completed' },
        { step: 'Run tests', status: 'completed' }
      ]
    });
    assert.ok(fromCodex);
    const t3 = mergeTaskListProgress(t2, fromCodex, 4000);
    assert.deepEqual(publicTaskItems(t3), [
      { step: 'Analyze schema', status: 'completed', durationMs: 1500 },
      { step: 'Run tests', status: 'completed', durationMs: 1500 }
    ]);
  });
});
