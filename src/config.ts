// All settings come from environment variables. See .env.example.

function env(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export const config = {
  port: Number(env("PORT", "3000")),
  publicBaseUrl: env("PUBLIC_BASE_URL", "http://localhost:3000").replace(/\/$/, ""),
  sessionSecret: env("SESSION_SECRET", "dev-only-secret-change-me"),
  databasePath: env("DATABASE_PATH", "./data/partsbot.db"),
  mediaDir: env("MEDIA_DIR", "./data/media"),
  timezone: env("TIMEZONE", "America/New_York"),
  companyName: env("COMPANY_NAME", "the office"),

  // First admin, created on startup if no admins exist yet.
  bootstrapAdminName: env("BOOTSTRAP_ADMIN_NAME", "Admin"),
  bootstrapAdminPhone: env("BOOTSTRAP_ADMIN_PHONE"),

  anthropic: {
    model: env("CLAUDE_MODEL", "claude-opus-5-5"),
    effort: env("CLAUDE_EFFORT", "medium") as "low" | "medium" | "high",
  },

  twilio: {
    accountSid: env("TWILIO_ACCOUNT_SID"),
    authToken: env("TWILIO_AUTH_TOKEN"),
    phoneNumber: env("TWILIO_PHONE_NUMBER"),
    // Set to "false" only for local testing behind a tunnel that rewrites URLs.
    validateSignature: env("TWILIO_VALIDATE_SIGNATURE", "true") !== "false",
  },

  deepgramApiKey: env("DEEPGRAM_API_KEY"),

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
    reminderMinutes: Number(env("APPROVAL_REMINDER_MINUTES", "15")),
    maxReminders: Number(env("APPROVAL_MAX_REMINDERS", "3")),
  },

  // A conversation with no new message for this long is closed.
  conversationIdleMinutes: Number(env("CONVERSATION_IDLE_MINUTES", "120")),
};

export const smsEnabled = () =>
  Boolean(config.twilio.accountSid && config.twilio.authToken && config.twilio.phoneNumber);
