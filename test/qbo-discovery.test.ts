import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeUrl, oauthEndpoints, resetOAuthEndpoints } from "../src/quickbooks/client.js";

beforeEach(() => {
  resetOAuthEndpoints();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("Intuit discovery document", () => {
  it("uses the addresses Intuit publishes, and reads them only once a day", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          authorization_endpoint: "https://appcenter.intuit.com/connect/oauth2-new",
          token_endpoint: "https://oauth.platform.intuit.com/oauth2/v2/tokens/bearer",
        }),
      ),
    );
    const url = await authorizeUrl("state123", fetchFn as unknown as typeof fetch);
    expect(url.startsWith("https://appcenter.intuit.com/connect/oauth2-new?")).toBe(true);
    expect(String((fetchFn.mock.calls[0] as unknown[])[0])).toBe("https://developer.api.intuit.com/.well-known/openid_configuration");
    expect((await oauthEndpoints(fetchFn as unknown as typeof fetch)).token_endpoint).toBe("https://oauth.platform.intuit.com/oauth2/v2/tokens/bearer");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("falls back to the standard addresses if the document can't be read or looks wrong", async () => {
    const down = vi.fn(async () => new Response("", { status: 503 }));
    expect((await oauthEndpoints(down as unknown as typeof fetch)).token_endpoint).toBe("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
    const spoofed = vi.fn(async () => new Response(JSON.stringify({ authorization_endpoint: "https://evil.example/oauth", token_endpoint: "https://evil.example/token" })));
    expect((await oauthEndpoints(spoofed as unknown as typeof fetch)).authorization_endpoint).toBe("https://appcenter.intuit.com/connect/oauth2");
  });
});
