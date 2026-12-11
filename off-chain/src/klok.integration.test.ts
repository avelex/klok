import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, type NetworkInput, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { ADA, hasBundledBlueprint, orderLimit, unitOf } from "./klok.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import { deriveDeployment, humanOrder, Klok, type KlokDeployment } from "./protocol.js";
import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";
import { planSettlement, PRICE_SCALE } from "./solver.js";

// End-to-end lifecycle of klok on a throwaway Yaci DevKit devnet (openspec
// `submission-compliance`): launch Settings, register settlement, create
// orders on both sides, settle a batch at one price, partially fill an order,
// pause (settlement refused, cancel accepted), unpause, cancel.
//
// It runs only when a devnet is up (INDEXER_URL, set by `just test`) and the
// blueprint is bundled; otherwise it skips. With CARDANO_INIT_REQUIRE_DEVNET
// set, a live devnet without a blueprint is a failure.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("klok on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but no bundled blueprint: build the on-chain component first.");
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 90): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const v = await fn();
    if (ok(v)) return v;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

(canRun ? describe : describe.skip)("klok on a Yaci devnet", () => {
  it("runs the whole lifecycle", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const newWallet = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      await provider.addressTopup(address, "10");
      await provider.addressTopup(address, "20000");
      await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 2);
      return { wallet, address, words };
    };
    const operator = await newWallet();
    const owner = await newWallet();
    const solver = await newWallet();

    const network: NetworkInput = await resolveNetwork(
      { network: "preprod", networkId: 0, provider: { kind: "yaci", url: indexerUrl, adminUrl }, mnemonic: operator.words },
      provider,
    );
    const submit = async (built: BuiltTx) => {
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash);
      return built.txHash;
    };

    // Launch Settings: unpaused, 5 bps protocol fee to the operator.
    const launch = await launchSettings({
      provider,
      wallet: operator.wallet,
      network,
      applyDelay: 0,
      params: { paused: false, feeBps: 5n, treasury: operator.address },
    });
    await submit(launch.built);
    const settings = new ProtocolSettings({ provider, wallet: operator.wallet, network, deployment: launch.deployment });

    // Register the settlement credential and publish the reference script.
    let deployment: KlokDeployment = deriveDeployment({
      network: "devnet",
      networkId: 0,
      settings: launch.deployment,
      treasury: operator.address,
    });
    const asOperator = new Klok({ provider, network, wallet: operator.wallet, deployment });
    await submit(await asOperator.registerCredential());
    const publish = await asOperator.publishReferenceScript();
    const refTx = await submit(publish);
    const refOut = publish.outputs.find((o) => o.label === "ref")!;
    deployment = { ...deployment, referenceScript: { txHash: refTx, outputIndex: refOut.outputIndex } };
    const as = (w: { wallet: MeshWallet }) => new Klok({ provider, network, wallet: w.wallet, deployment });
    const klokOwner = as(owner);
    const klokSolver = as(solver);
    const stable = deployment.stablecoin;

    // Test stablecoin for the owner (to sell) and the solver (stock).
    await submit(await klokOwner.mintStable(1_000_000_000n));
    await submit(await klokSolver.mintStable(1_000_000_000n));

    // Orders on both sides whose limits already cross at 1.00 tUSD/ADA.
    const order = async (side: "sell-ada" | "sell-usd", start: string, end: string, amount = 100_000_000n) => {
      const now = BigInt(await chainTime(provider));
      return humanOrder({
        side,
        amount,
        startPrice: BigInt(Math.round(Number(start) * 1e6)),
        endPrice: BigInt(Math.round(Number(end) * 1e6)),
        now: now - 30_000n,
        decayMs: 60_000n,
        expiryMs: 3_600_000n,
        maxFeeBps: 30n,
        stable,
      });
    };
    await submit(
      await klokOwner.createOrders([await order("sell-ada", "1.02", "0.97"), await order("sell-usd", "0.98", "1.03")]),
    );
    const params = { feeBps: 5n, treasury: operator.address };

    // Settle both at one clearing price.
    const now1 = await chainTime(provider);
    const open1 = await klokSolver.listOrders();
    expect(open1).toHaveLength(2);
    const plan = planSettlement(open1, BigInt(now1), PRICE_SCALE, params.feeBps, {
      base: ADA,
      quote: stable,
      marginBps: 0n,
      maxBatch: 10,
    });
    expect(plan?.fills).toHaveLength(2);
    const settled = await klokSolver.settle({
      fills: plan!.fills,
      clearing: plan!.clearing,
      ...params,
      validFrom: now1,
      validUntil: now1 + 120_000,
    });
    await submit(settled);
    expect(await klokSolver.listOrders()).toHaveLength(0);
    // The settlement feed reads it back with its clearing price.
    const [feed] = await klokSolver.recentSettlements(3);
    expect(feed?.txHash).toBe(settled.txHash);
    expect(feed?.orders).toHaveLength(2);
    expect(feed?.price).toBe((plan!.clearing.priceNum * PRICE_SCALE) / plan!.clearing.priceDen);
    // The ADA seller was paid at least its limit in tUSD.
    const adaFill = plan!.fills.find((f) => f.order.sell.policy === "")!;
    const payout = settled.outputs.find((o) => o.address === owner.address && (o.value[unitOf(stable)] ?? 0n) > 0n)!;
    const limitNow = orderLimit(adaFill.order, BigInt(now1));
    expect(payout.value[unitOf(stable)]! * adaFill.order.priceDenom).toBeGreaterThanOrEqual(
      adaFill.amount * limitNow,
    );

    // Partial fill: 40 of 100 ADA; the remainder keeps the terms and points back.
    await submit(await klokOwner.createOrder(await order("sell-ada", "1.00", "0.95")));
    const [partial] = await klokSolver.listOrders();
    const now2 = await chainTime(provider);
    await submit(
      await klokSolver.settle({
        fills: [{ utxo: partial!.utxo, order: partial!.order, amount: 40_000_000n }],
        clearing: { base: ADA, quote: stable, priceNum: PRICE_SCALE, priceDen: PRICE_SCALE },
        ...params,
        validFrom: now2,
        validUntil: now2 + 120_000,
      }),
    );
    const [rest] = await klokSolver.listOrders();
    expect(rest?.available).toBe(60_000_000n);
    expect(rest?.order.prevInput).toEqual(partial!.utxo.input);

    // Pause: settlement is refused, cancel still works.
    const setPaused = async (paused: boolean) => {
      const { params: current } = await settings.read();
      const proposal = await settings.propose({ ...current, paused }, { ttlMs: 20_000 });
      await submit(proposal.built);
      await waitUntil(provider, proposal.applyAfter);
      await submit(await settings.apply());
      expect((await settings.read()).params.paused).toBe(paused);
    };
    await submit(await klokOwner.createOrder(await order("sell-ada", "1.00", "0.95")));
    const waiting = (await klokSolver.listOrders()).find((o) => o.order.prevInput === null)!;
    await setPaused(true);
    const now3 = await chainTime(provider);
    await expect(
      klokSolver.settle({
        fills: [{ utxo: waiting.utxo, order: waiting.order, amount: waiting.available }],
        clearing: { base: ADA, quote: stable, priceNum: PRICE_SCALE, priceDen: PRICE_SCALE },
        ...params,
        validFrom: now3,
        validUntil: now3 + 120_000,
      }),
    ).rejects.toThrow();
    await submit(await klokOwner.cancel([rest!.utxo]));

    // Unpause: settlement works again; then the owner cancels the last order.
    await setPaused(false);
    const now4 = await chainTime(provider);
    await submit(
      await klokSolver.settle({
        fills: [{ utxo: waiting.utxo, order: waiting.order, amount: 50_000_000n }],
        clearing: { base: ADA, quote: stable, priceNum: PRICE_SCALE, priceDen: PRICE_SCALE },
        ...params,
        validFrom: now4,
        validUntil: now4 + 120_000,
      }),
    );
    const [last] = await klokSolver.listOrders();
    expect(last?.available).toBe(50_000_000n);
    await submit(await klokOwner.cancel([last!.utxo]));
    expect(await klokSolver.listOrders()).toHaveLength(0);

    // A stranger cannot cancel: the solver's transaction lacks the owner's
    // signature, and the ledger refuses it.
    await submit(await klokOwner.createOrder(await order("sell-ada", "1.00", "0.95")));
    const [fresh] = await klokSolver.listOrders();
    await expect(klokSolver.cancel([fresh!.utxo]).then(submit)).rejects.toThrow();
    await submit(await klokOwner.cancel([fresh!.utxo]));
  }, 900_000);
});
