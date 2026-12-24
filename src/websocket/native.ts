export function openWebSocket(url: URL): WebSocket {
  return new WebSocket(url);
}
