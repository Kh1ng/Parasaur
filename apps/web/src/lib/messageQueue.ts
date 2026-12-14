import type { ChatInteractionMode } from '@git-agent-harness/shared';

export interface QueuedChatMessage {
  id: string;
  text: string;
  mode: ChatInteractionMode;
  createdAt: number;
}

export const MAX_QUEUED_MESSAGES = 20;

export function enqueueMessage(
  queue: readonly QueuedChatMessage[],
  text: string,
  mode: ChatInteractionMode = 'build',
  now: number = Date.now(),
  id: string = `q-${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`
): QueuedChatMessage[] {
  const trimmed = text.trim();
  if (!trimmed || queue.length >= MAX_QUEUED_MESSAGES) return [...queue];
  return [...queue, { id, text: trimmed, mode, createdAt: now }];
}

export function removeQueuedMessage(
  queue: readonly QueuedChatMessage[],
  id: string
): QueuedChatMessage[] {
  return queue.filter((item) => item.id !== id);
}

export function updateQueuedMessage(
  queue: readonly QueuedChatMessage[],
  id: string,
  text: string
): QueuedChatMessage[] {
  const trimmed = text.trim();
  if (!trimmed) return removeQueuedMessage(queue, id);
  return queue.map((item) => (item.id === id ? { ...item, text: trimmed } : item));
}

export function moveQueuedMessage(
  queue: readonly QueuedChatMessage[],
  id: string,
  direction: 'up' | 'down'
): QueuedChatMessage[] {
  const index = queue.findIndex((item) => item.id === id);
  if (index === -1) return [...queue];
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= queue.length) return [...queue];
  const next = [...queue];
  const [moved] = next.splice(index, 1);
  next.splice(target, 0, moved);
  return next;
}

export function dequeueNextMessage(
  queue: readonly QueuedChatMessage[]
): { next: QueuedChatMessage | null; rest: QueuedChatMessage[] } {
  if (queue.length === 0) return { next: null, rest: [] };
  const [next, ...rest] = queue;
  return { next, rest };
}
