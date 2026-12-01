import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeCliqChannelName,
  computeLegacyHashedCliqChannelName,
  sanitizeCliqChannelAddress,
} from "./cliq-channel-name";

const job154867 = {
  jobNumber: "154867",
  title: "Engineering",
  address: "Lot 2, #2561 Springbrook Road, Springbrook 4213",
};

describe("computeCliqChannelName", () => {
  it("strips # from the address so Cliq URLs stay valid", () => {
    assert.equal(sanitizeCliqChannelAddress("Lot 2, #2561 Springbrook Road"), "Lot 2, 2561 Springbrook Road");
    const name = computeCliqChannelName(job154867);
    assert.equal(name.includes("#"), false);
    assert.match(name, /^154867-Eng - /);
    assert.equal(name.endsWith(","), false);
    assert.ok(name.length <= 50);
  });

  it("keeps the old hashed/truncated name for lookup", () => {
    const legacy = computeLegacyHashedCliqChannelName(job154867);
    assert.equal(legacy, "154867-Eng - Lot 2, #2561 Springbrook Road,");
  });
});
