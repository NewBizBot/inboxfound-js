import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const cjsEntry = resolve(__dirname, "..", "dist", "cjs", "index.js");

describe("CommonJS build smoke test", () => {
  it("loads dist/cjs/index.js via require() and exposes SDK surface", async () => {
    expect(existsSync(cjsEntry)).toBe(true);

    const require = createRequire(import.meta.url);
    const mod = require(cjsEntry) as typeof import("../src/index.js");

    expect(typeof mod.InboxFound).toBe("function");
    expect(typeof mod.createClient).toBe("function");
    expect(typeof mod.rescueCsv).toBe("function");
    expect(typeof mod.parseCsv).toBe("function");
    expect(typeof mod.AuthenticationError).toBe("function");
    expect(typeof mod.RateLimitError).toBe("function");

    const client = mod.createClient();
    const skipped = await client.verify({
      email: "rachel@example.com",
      upstreamStatus: "valid",
      onlyCatchAllOrRisky: true,
    });
    expect(mod.isSkippedVerifyResponse(skipped)).toBe(true);
  });
});
