import { defineConfig } from "vitest/config";

// Few workers: this laptop runs out of memory with the default.
export default defineConfig({ test: { maxWorkers: 4 } });
