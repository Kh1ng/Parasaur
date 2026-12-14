import {
  MAX_QUEUED_MESSAGES,
  dequeueNextMessage,
  enqueueMessage,
  moveQueuedMessage,
  removeQueuedMessage,
  updateQueuedMessage
} from './messageQueue.js';

describe('messageQueue', () => {
  test('enqueues, updates, reorders, dequeues, and removes messages', () => {
    let q = enqueueMessage([], '  First follow-up  ', 'build', 100, 'q1');
    q = enqueueMessage(q, 'Second follow-up', 'plan', 200, 'q2');
    q = enqueueMessage(q, '   ', 'build', 300, 'q3');
    expect(q.map((item) => [item.id, item.text, item.mode])).toEqual([
      ['q1', 'First follow-up', 'build'],
      ['q2', 'Second follow-up', 'plan']
    ]);

    q = moveQueuedMessage(q, 'q2', 'up');
    expect(q.map((item) => item.id)).toEqual(['q2', 'q1']);

    q = updateQueuedMessage(q, 'q2', 'Updated second');
    expect(q[0].text).toBe('Updated second');

    const { next, rest } = dequeueNextMessage(q);
    expect(next?.id).toBe('q2');
    expect(rest.map((item) => item.id)).toEqual(['q1']);

    expect(removeQueuedMessage(rest, 'q1')).toEqual([]);
  });

  test('enforces maximum queue length', () => {
    let q = enqueueMessage([], 'item 0', 'build', 0, 'q0');
    for (let i = 1; i < MAX_QUEUED_MESSAGES + 5; i += 1) {
      q = enqueueMessage(q, `item ${i}`, 'build', i, `q${i}`);
    }
    expect(q).toHaveLength(MAX_QUEUED_MESSAGES);
  });
});
