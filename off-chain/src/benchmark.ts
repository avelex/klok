import { ADA } from "./klok.js";
import {
  createKlokFromEnv,
  deploymentName,
  deploymentPath,
  loadDeployment,
  loadEnv,
  topupOnDevnet,
  waitForTx,
} from "./node.js";
import { humanOrder } from "./protocol.js";
import { chainTime } from "./settings.js";
import { PRICE_SCALE } from "./solver.js";

// Settlement cost by batch size (spec/klok.md §10). Run against a local devnet
// with a deployment: `just -f off-chain/Justfile benchmark 2 5 10 15 20`.
// For each size it creates that many orders selling 10 ADA, builds (and
// evaluates, without submitting) one settlement of all of them, prints the
// transaction size and execution units, and cancels the orders. The orders ask
// 100 tUSD/ADA or more, so a running solver leaves them alone.

const LIMITS = { size: 16_384, mem: 16_500_000n, steps: 10_000_000_000n };

async function main(): Promise<void> {
  const sizes = process.argv.slice(2).map(Number);
  if (sizes.length === 0 || sizes.some((n) => !Number.isInteger(n) || n < 1)) {
    throw new Error("usage: benchmark <batch-size>...");
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing configuration: ${env.missing.join(", ")}`);
  const deployment = loadDeployment(deploymentPath(deploymentName(env.env)));
  if (deployment === null) throw new Error("No deployment record; run `just deploy` first");
  const { klok, provider, wallet, settings } = await createKlokFromEnv({ env: env.env, deployment });
  const address = await wallet.getChangeAddress();
  const submit = async (built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string }) => {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
  };
  const stock = BigInt(Math.max(...sizes)) * 1_100_000_000n;
  await topupOnDevnet(provider, address, "100000");
  await submit(await klok.mintStable(stock));
  const { params } = await settings.read();

  console.log("| Orders | Size (bytes) | Memory | CPU steps | Fits |");
  console.log("|---:|---:|---:|---:|:---:|");
  for (const n of sizes) {
    const now = BigInt(await chainTime(provider));
    const request = humanOrder({
      side: "sell-ada",
      amount: 10_000_000n,
      startPrice: 101n * PRICE_SCALE,
      endPrice: 100n * PRICE_SCALE,
      now,
      decayMs: 600_000n,
      expiryMs: 3_600_000n,
      maxFeeBps: 30n,
      stable: deployment.stablecoin,
    });
    const created = await klok.createOrders(Array.from({ length: n }, () => request));
    await submit(created);
    const mine = (await klok.listOrders()).filter((o) => o.utxo.input.txHash === created.txHash);
    const t = await chainTime(provider);
    let row: string;
    try {
      const built = await klok.settle({
        fills: mine.map((o) => ({ utxo: o.utxo, order: o.order, amount: o.available })),
        clearing: { base: ADA, quote: deployment.stablecoin, priceNum: 102n * PRICE_SCALE, priceDen: PRICE_SCALE },
        feeBps: params.feeBps,
        treasury: params.treasury,
        validFrom: t,
        validUntil: t + 120_000,
      });
      // Unsigned size; one key witness adds about 100 bytes.
      const size = built.tx.length / 2;
      const { mem, steps } = built.exUnits;
      const fits = size + 100 <= LIMITS.size && mem <= LIMITS.mem && steps <= LIMITS.steps;
      row = `| ${n} | ${size} | ${mem} | ${steps} | ${fits ? "yes" : "no"} |`;
    } catch (err) {
      row = `| ${n} | build failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 80)} | | | no |`;
    }
    console.log(row);
    await submit(await klok.cancel(mine.map((o) => o.utxo)));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
