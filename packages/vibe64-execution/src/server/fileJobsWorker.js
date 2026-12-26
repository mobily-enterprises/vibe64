// The worker of public Vibe64's file jobs (fileJobs.js): the jobs a caller runs off the editor's main thread, each the
// same function it would call on it. The release ships this file as a runtime entry of its own
// (tooling/release/runtime-package.mjs), since a worker starts from a file.
import { serveFileJobs } from "./fileJobs.js";
import { removeTree } from "./removeTree.js";

serveFileJobs({ removeTree });
