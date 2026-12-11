import { describe, expect, it } from "vitest";
import { TabGrant } from "../../src/browser/tab-grant.js";

const tab = { id: 42, origin: "https://example.com" };

describe("Chrome tab grant", () => {
  it("rejects other tasks, tabs and origins", () => {
    const grant = new TabGrant("job", tab, 100);
    expect(grant.allows("job", tab, 99)).toBe(true);
    expect(grant.allows("other", tab, 99)).toBe(false);
    expect(grant.allows("job", { ...tab, id: 43 }, 99)).toBe(false);
    expect(grant.allows("job", { ...tab, origin: "https://other.example" }, 99)).toBe(false);
    expect(grant.allows("job", tab, 100)).toBe(false);
  });

  it("requires a fresh grant after revocation", () => {
    const grant = new TabGrant("job", tab, 100);
    grant.revoke();
    expect(grant.allows("job", tab, 99)).toBe(false);
  });
});
