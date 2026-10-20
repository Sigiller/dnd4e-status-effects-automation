/** The parts of socket.io's client Socket this module uses; fvtt-types leaves game.socket loosely typed. */
export interface SocketLike {
  emit: (event: string, ...args: unknown[]) => unknown;
  listeners: (event: string) => ((...args: unknown[]) => void)[];
  off: (event: string, listener: (...args: unknown[]) => void) => unknown;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export function gameSocket(): SocketLike {
  return game.socket as unknown as SocketLike;
}

/** Deliver a message to this client's listeners for a socket event, exactly as if the server had sent it. */
export function receiveSocketEvent(event: string, ...args: unknown[]): void {
  for (const listener of gameSocket().listeners(event)) listener(...args);
}
