import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      MEDIA_DIR: "./data/test-media",
      PUBLIC_BASE_URL: "https://parts.example.com",
      SESSION_SECRET: "test-secret",
      TIMEZONE: "America/New_York",
      DEEPGRAM_API_KEY: "",
      DRIVE_TIMES: "off",
      GOOGLE_MAPS_API_KEY: "",
      CREDENTIALS_KEY: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
    },
  },
});
