import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    env: {
      MEDIA_DIR: "./data/test-media",
      PUBLIC_BASE_URL: "https://parts.example.com",
      SESSION_SECRET: "test-secret",
      TIMEZONE: "America/New_York",
      TWILIO_VALIDATE_SIGNATURE: "false",
      DEEPGRAM_API_KEY: "",
    },
  },
});
