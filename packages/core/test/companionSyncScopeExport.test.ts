// covers: devices.companion.protocol
import { describe, expect, it } from "vitest";
import {
  CompanionRoster,
  CompanionSyncEngine,
  newDeviceSetSecret,
  randomBytes,
  seedSigner,
  type CompanionEngineSnapshot,
  type CompanionScope,
} from "../src/index";

/*
 * A store that keeps the engine's snapshot as one record per scope saves only the scopes `takeChangedScopes` names
 * (`exportScope` each) and the rest (`exportSnapshotHead`): put back together they are `exportSnapshot()` exactly.
 */

function engine(maxEntriesPerScope?: number): CompanionSyncEngine {
  const signer = seedSigner(randomBytes(32));
  const roster = new CompanionRoster(newDeviceSetSecret(), [{ key: signer.publicKey, role: "client" }]);
  return new CompanionSyncEngine({ deviceKey: signer.publicKey, role: "client", roster, ...(maxEntriesPerScope ? { maxEntriesPerScope } : {}) });
}

let n = 0;
function message(e: CompanionSyncEngine, scope: CompanionScope, itemId = `m${++n}`, revision = 1): void {
  const kind = scope.startsWith("group:") ? "group.message" : "chat.message";
  const res = e.appendDelta({ scope, itemId, revision, kind, timestamp: 1_000 + ++n, payload: { id: itemId, text: "hi" } });
  expect(res.ok).toBe(true);
}

function joined(e: CompanionSyncEngine): CompanionEngineSnapshot {
  const scopes: CompanionEngineSnapshot["scopes"] = {};
  for (const scope of e.listScopes().sort()) {
    const part = e.exportScope(scope);
    if (part) scopes[scope] = part;
  }
  return { ...e.exportSnapshotHead(), scopes };
}

describe("CompanionSyncEngine per-scope export", () => {
  it("names only the scopes a change touched, and the parts join into exportSnapshot()", () => {
    const e = engine(3);
    expect(e.takeChangedScopes()).toEqual([]);
    for (let i = 0; i < 5; i++) message(e, "chat:a");
    message(e, "chat:b");
    expect(e.takeChangedScopes()).toEqual(["chat:a", "chat:b"]);
    expect(e.takeChangedScopes()).toEqual([]);

    // Past the 3-entry log, the oldest winners are kept as evicted ones, in chat:a's part only.
    expect(e.exportScope("chat:a")?.evicted?.length).toBe(2);
    expect(e.exportScope("chat:c")).toBeUndefined();
    expect(e.exportSnapshotHead().scopes).toEqual({});
    expect(joined(e)).toEqual(e.exportSnapshot());

    message(e, "chat:b", "edit-me");
    message(e, "chat:b", "edit-me", 2);
    expect(e.takeChangedScopes()).toEqual(["chat:b"]);
    expect(joined(e)).toEqual(e.exportSnapshot());
  });

  it("a dropped scope is named once and has no part left; a restore names every scope it held or replaced", () => {
    const e = engine();
    message(e, "chat:a");
    message(e, "group:g1");
    e.takeChangedScopes();
    expect(e.dropScope("chat:a")).toBe(true);
    expect(e.takeChangedScopes()).toEqual(["chat:a"]);
    expect(e.exportScope("chat:a")).toBeUndefined();
    expect(e.exportSnapshotHead().droppedScopes).toEqual(["chat:a"]);

    const other = engine();
    message(other, "chat:z");
    other.takeChangedScopes();
    expect(other.restoreSnapshot(e.exportSnapshot())).toEqual({ ok: true, value: true });
    expect(other.takeChangedScopes()).toEqual(["chat:z", "group:g1"]);
    expect(joined(other)).toEqual(e.exportSnapshot());
  });
});
