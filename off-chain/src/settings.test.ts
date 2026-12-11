import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { settingsValueData } from "./klok.js";
import { decodeSettings, type SettingsDeployment, settingsRefFor } from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

const TREASURY = "addr_test1vpzyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3q5drxww";
const live = { paused: false, feeBps: 5n, treasury: TREASURY };

const cbor = (current: unknown, next: unknown, nextApply: number | null) =>
  serializeData(settingsDatumToData({ current, next, nextApply } as never), "Mesh");

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(settingsRefFor(DEPLOYMENT, 0).policyId);
  });

  it("round-trips pause, fee and treasury with a pending proposal", () => {
    const paused = { ...live, paused: true, feeBps: 10n };
    const datum = cbor(settingsValueData(live), settingsValueData(paused), 1_700_000_000_000);
    expect(decodeSettings(datum, 0).state).toEqual({
      params: live,
      pending: { params: paused, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    expect(decodeSettings(cbor(settingsValueData(live), null, null), 0).state).toEqual({
      params: live,
      pending: null,
    });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    expect(() => decodeSettings(cbor(mConStr0([5]), null, null), 0)).toThrow();
  });
});
