import WebSocket from 'ws';

/**
 * Safely closes or terminates a `ws` WebSocket without risking an uncaught
 * `'error'` event (for example, calling `terminate()` or `close()` while in
 * `CONNECTING` emits "WebSocket was closed before the connection was established").
 */
export function safeCloseWebSocket(
  ws: WebSocket,
  mode: 'close' | 'terminate' = 'close',
): void {
  ws.removeAllListeners();
  ws.on('error', () => {
    // Absorb expected abort/teardown errors so Node never throws an uncaught exception.
  });
  try {
    if (mode === 'terminate' || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    } else if (ws.readyState === WebSocket.OPEN) {
      ws.close();
    }
  } catch {
    // Ignore synchronous teardown errors
  }
}
