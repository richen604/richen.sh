import { runVideoCLI } from "../src/blog/art/video.ts";

runVideoCLI().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
