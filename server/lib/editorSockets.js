// The editor's WebSocket server (@fastify/websocket), which every native socket route shares: a terminal, browser
// lifecycle, a lent browser's. It closes a socket that sends a frame over 1 MiB (1009), and so ends a browser loan whose
// browser sends one; file attachments use their own upload API. Realtime's Socket.IO server (/socket.io) is a separate
// one with its own message limit. server.js registers the plugin with these options, and tests that run a socket route
// as the editor does register it with the same.

const EDITOR_SOCKET_MAX_FRAME_BYTES = 1024 * 1024;

const EDITOR_WEBSOCKET_OPTIONS = Object.freeze({ options: Object.freeze({ maxPayload: EDITOR_SOCKET_MAX_FRAME_BYTES }) });

export { EDITOR_SOCKET_MAX_FRAME_BYTES, EDITOR_WEBSOCKET_OPTIONS };
