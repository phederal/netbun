import { fetch } from "./fetch";
import { WebSocket } from "./websocket";

/** Replace the global fetch. */
export function fetchPatch(): void {
	globalThis.fetch = fetch as typeof globalThis.fetch;
}

/** Replace the global WebSocket. */
export function webSocketPatch(): void {
	globalThis.WebSocket = WebSocket as unknown as typeof globalThis.WebSocket;
}
