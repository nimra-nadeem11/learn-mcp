import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// `cf dev` and `cf build` bundle the Worker with Vite. The Worker's own settings
// are in cloudflare.config.ts, which the plugin reads by itself.
export default defineConfig({
  plugins: [cloudflare()],
  // A fixed port, because BETTER_AUTH_URL in cloudflare.config.ts must match it. With
  // strictPort, a busy port is an error instead of a silent move to another one.
  server: { port: 8798, strictPort: true },
});
