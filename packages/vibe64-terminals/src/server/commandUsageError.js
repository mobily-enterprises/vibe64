// A helper command's refusal of its own input (an option it doesn't read, a missing or oversized value): a 400 whose
// message says what the command takes.
import { vibe64Error } from "@local/vibe64-core/server/core";

/** @param {string} message @param {string} code */
const usageError = (message, code) => vibe64Error(message, code, { status: 400 });

export { usageError };
