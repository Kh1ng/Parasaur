import { useState } from 'react';
import type { ClientMessage } from '@git-agent-harness/contracts';
import { useWebSocket } from '../ws/WebSocketContext.js';

/** Records what sendMessage returned for the last click, so specs can assert
 * the enqueued/declined boolean. */
export function WebSocketSendProbe({ message }: { message: ClientMessage }) {
  const { sendMessage } = useWebSocket();
  const [result, setResult] = useState('none');
  return (
    <div>
      <button type="button" onClick={() => setResult(String(sendMessage(message)))}>send</button>
      <span>result:{result}</span>
    </div>
  );
}
