import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { latestCompletedFileIds } from "./attachmentCategories.ts";

describe("latestCompletedFileIds", () => {
  it("returns empty when there are no dated files", () => {
    assert.deepEqual([...latestCompletedFileIds([])], []);
    assert.deepEqual([...latestCompletedFileIds([{ id: "a" }])], []);
  });

  it("treats one upload session as the latest set", () => {
    const ids = latestCompletedFileIds([
      { id: "a", createdAt: "2026-11-30T09:00:00.000Z" },
      { id: "b", createdAt: "2026-11-30T09:02:00.000Z" },
    ]);
    assert.deepEqual([...ids].sort(), ["a", "b"]);
  });

  it("highlights only the later same-day batch", () => {
    const ids = latestCompletedFileIds([
      { id: "morning-1", createdAt: "2026-11-30T04:00:00.000Z" },
      { id: "morning-2", createdAt: "2026-11-30T04:03:00.000Z" },
      { id: "evening-1", createdAt: "2026-11-30T11:00:00.000Z" },
      { id: "evening-2", createdAt: "2026-11-30T11:01:00.000Z" },
    ]);
    assert.deepEqual([...ids].sort(), ["evening-1", "evening-2"]);
  });
});
