// All settings come from environment variables. See .env.example.

function env(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export const config = {
  port: Number(env("PORT", "3000")),
  // On Render, RENDER_EXTERNAL_URL is set automatically to the service's https address.
  publicBaseUrl: env("PUBLIC_BASE_URL", env("RENDER_EXTERNAL_URL", "http://localhost:3000")).replace(/\/$/, ""),
  sessionSecret: env("SESSION_SECRET", "dev-only-secret-change-me"),
  databasePath: env("DATABASE_PATH", "./data/partsbot.db"),
  mediaDir: env("MEDIA_DIR", "./data/media"),
  timezone: env("TIMEZONE", "America/New_York"),
  companyName: env("COMPANY_NAME", ""),

  // First admin, created on startup if no admins exist yet. A sign-in link for them is printed in the server log.
  bootstrapAdminName: env("BOOTSTRAP_ADMIN_NAME", "Admin"),
  bootstrapAdminPhone: env("BOOTSTRAP_ADMIN_PHONE"),

  anthropic: {
    model: env("CLAUDE_MODEL", "claude-opus-5-5"),
    effort: env("CLAUDE_EFFORT", "medium") as "low" | "medium" | "high",
  },

  // Web push notifications. Generated automatically on first start if not set.
  vapid: {
    publicKey: env("VAPID_PUBLIC_KEY"),
    privateKey: env("VAPID_PRIVATE_KEY"),
  },

  deepgramApiKey: env("DEEPGRAM_API_KEY"),

  // Drive times from the tech to each supply house. With a Google Maps key: Google, with live traffic.
  // Without: OpenStreetMap's free public services (no traffic). "off" turns drive times off.
  googleMapsApiKey: env("GOOGLE_MAPS_API_KEY"),
  driveTimes: env("DRIVE_TIMES", env("GOOGLE_MAPS_API_KEY") ? "google" : "osm") as "google" | "osm" | "off",

  // 32-byte key (64 hex characters) that encrypts stored website logins and mailbox passwords.
  credentialsKey: env("CREDENTIALS_KEY"),

  // Outlook / Microsoft 365 mailbox for sign-in codes (Microsoft Entra app registration).
  microsoft: {
    clientId: env("MS_CLIENT_ID"),
    clientSecret: env("MS_CLIENT_SECRET"),
    tenant: env("MS_TENANT", "common"),
  },

  quickbooks: {
    clientId: env("QBO_CLIENT_ID"),
    clientSecret: env("QBO_CLIENT_SECRET"),
    environment: env("QBO_ENVIRONMENT", "production") as "production" | "sandbox",
    installItemName: env("QBO_INSTALL_ITEM_NAME", "Installation"),
    syncHour: Number(env("QBO_SYNC_HOUR", "2")),
    defaultPartsYears: Number(env("DEFAULT_PARTS_YEARS", "10")),
    defaultLaborYears: Number(env("DEFAULT_LABOR_YEARS", "1")),
  },

  approvals: {
    // Minutes to wait before each reminder: 3 reminders 5 minutes apart, then 3 more 10 minutes apart, then stop.
    reminderSchedule: env("APPROVAL_REMINDER_SCHEDULE", "5,5,5,10,10,10")
      .split(",")
      .map((m) => Number(m.trim()))
      .filter((m) => m > 0),
  },

  // A chat with no new message for this long starts fresh next time.
  conversationIdleMinutes: Number(env("CONVERSATION_IDLE_MINUTES", "120")),
};

/** "Fleming Brothers Parts", or just "Parts" when no company name is set. */
export const appName = (): string => (config.companyName ? `${config.companyName} Parts` : "Parts");
