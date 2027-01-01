import { defineConfig } from "vitest/config";
import { createServer } from "node:http";

export default defineConfig(async () => {
  const restricted = await new Promise<boolean>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EPERM" || err.code === "EACCES") resolve(true);
      else reject(err);
    });
    probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(false)));
  });
  if (restricted) console.warn("[Vitest] TCP listen denied; running HTTP / WebSocket tests over in-process streams.");
  return {
    test: {
      include: ["packages/**/*.test.ts", "apps/**/*.test.ts", "scripts/**/*.test.ts"],
      environment: "node",
      setupFiles: restricted ? ["./scripts/test-loopback.mjs"] : [],
    },
  };
});
