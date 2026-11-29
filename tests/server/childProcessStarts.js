import { ChildProcess } from "node:child_process";

/**
 * Records every child process this test process starts from now on (Node's spawn, execFile, exec and fork all start
 * one through ChildProcess.prototype.spawn), as its command and arguments, until `stop()`. A test that proves how
 * many processes a read starts asserts on `starts`; on a host, each of them waits for its own turn to start.
 * @returns {{ starts: { command: string, args: string[] }[], stop: () => void }}
 */
function recordChildProcessStarts() {
  const starts = [];
  const original = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function recordedSpawn(options) {
    starts.push({ command: String(options?.file || ""), args: (options?.args || []).slice(1).map(String) });
    return original.call(this, options);
  };
  return {
    starts,
    stop() {
      ChildProcess.prototype.spawn = original;
    }
  };
}

export { recordChildProcessStarts };
