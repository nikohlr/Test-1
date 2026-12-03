import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Reachable from laptop, PC and phone in the same network (http://<IP>:5173/terminal).
    host: true,
    proxy: {
      // xfwd: pass the real client address on (X-Forwarded-For). Without it every device in the
      // network would look like "localhost" to the server and skip the terminal's access check.
      "/api": { target: "http://localhost:4000", xfwd: true },
      "/media": "http://localhost:4000",
    },
  },
});
