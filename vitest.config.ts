import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
    alias: { "@app-messages": new URL("./messages/en.json", import.meta.url).pathname },
  },
  test: {
    environment: "node",
    // `worker/` is the future Baileys worker process; including its tests
    // here lets the Phase 2 scaffolding land without touching this file.
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "worker/**/*.test.ts",
      "scripts/**/*.test.ts",
    ],
    // Dummy secret — encryption.ts reads this at module load. Tests
    // never hit a real WhatsApp/Supabase service, so any 32-byte hex
    // string will do; keep it lexically identical to the CI build env
    // so behaviour matches.
    env: {
      ENCRYPTION_KEY:
        "0000000000000000000000000000000000000000000000000000000000000000",
    },
    clearMocks: true,
  },
});
