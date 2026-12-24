import { type ClientOptions, WebSocket as NodeWebSocket } from "ws";

/**
 * The WebSocket of Node.js waits for the other side to close too. If that is a server
 * without power, the program would not end for minutes.
 */
const OPTIONS: ClientOptions & { closeTimeout: number } = { closeTimeout: 1_000 };

export function openWebSocket(url: URL): WebSocket {
  return new NodeWebSocket(url, OPTIONS) as unknown as WebSocket;
}
