import { describe, expect, it } from "vitest";
import { networkReason } from "../src/engine/paymentAdapters/networkReason";
import { createFailure } from "../src/engine/paymentAdapters/walletInstances";
// covers: wallet.instances.first-run, wallet.instances.create

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

describe("a wallet that could not be made says why in a person's words", () => {
  it("a request given up or timed out did not answer in time, whatever the browser calls it", () => {
    for (const error of [named("AbortError", "Fetch is aborted"), named("TimeoutError", "signal timed out"), new Error("This operation was aborted")])
      expect(networkReason(error, "rpc.example")).toBe("rpc.example did not answer in time");
    expect(networkReason(named("AbortError", "Fetch is aborted"))).toBe("The network did not answer in time");
  });

  it("a request that never left could not reach it", () => {
    for (const error of [new TypeError("Failed to fetch"), new TypeError("Load failed"), new TypeError("NetworkError when attempting to fetch resource.")])
      expect(networkReason(error, "rpc.example")).toBe("Could not reach rpc.example");
  });

  it("the Ark SDK's failed request names the host it asked, from its URL", () => {
    const failed = (cause?: unknown) => Object.assign(new Error("Network request failed: GET https://arkade.computer/v1/info"), { name: "FetchError", cause });
    expect(networkReason(failed(new TypeError("Failed to fetch")))).toBe("Could not reach arkade.computer");
    expect(networkReason(failed(named("TimeoutError", "signal timed out")))).toBe("arkade.computer did not answer in time");
    // Its cause lost on the way (a wrapper kept the words only): still out of reach.
    expect(networkReason(failed())).toBe("Could not reach arkade.computer");
    expect(createFailure("Mainnet Ark", failed(new TypeError("Failed to fetch"))))
      .toBe("Could not create the Mainnet Ark wallet: Could not reach arkade.computer. Nothing was saved; try again.");
  });

  it("anything else keeps its own words", () => {
    expect(networkReason(new Error("Could not reach testnut.cashu.space."))).toBeNull();
    expect(networkReason(new Error("RPC chain does not match this wallet"))).toBeNull();
  });

  it("a first setup's failure reads as a sentence, not as the browser's words", () => {
    expect(createFailure("Testnet USDT", named("AbortError", "Fetch is aborted")))
      .toBe("Could not create the Testnet USDT wallet: The network did not answer in time. Nothing was saved; try again.");
    expect(createFailure("Testnet USDT", new Error("ethereum-sepolia-rpc.publicnode.com did not answer in time")))
      .toBe("Could not create the Testnet USDT wallet: ethereum-sepolia-rpc.publicnode.com did not answer in time. Nothing was saved; try again.");
  });
});
