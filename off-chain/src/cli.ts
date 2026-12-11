import type { UTxO } from "@meshsdk/core";

import { ADA, getBundledValidators, hasBundledBlueprint, orderLimit } from "./klok.js";
import {
  createKlokFromEnv,
  createWalletFromEnv,
  deploymentName,
  deploymentPath,
  type KlokEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { deriveDeployment, humanOrder, Klok, type KlokDeployment } from "./protocol.js";
import { chainTime, launchSettings, PROPOSE_TTL_MS } from "./settings.js";
import {
  fixedPrice,
  formatPrice,
  parsePrice,
  PRICE_SCALE,
  type PriceSource,
  runSolver,
  tickerPrice,
} from "./solver.js";

// The klok command line. Every command reads the network from ../.env (a local
// devnet when INDEXER_URL is set, else Demeter with DEMETER_API_KEY) and the
// wallet from MNEMONIC; see .env.example. Run `npx tsx src/cli.ts help`.

const USAGE: Record<string, string> = {
  status: "status",
  deploy: "deploy [fee-bps=5] [treasury-address=wallet] [apply-delay-ms=0]",
  pause: "pause",
  unpause: "unpause",
  "set-fee": "set-fee <fee-bps>",
  mint: "mint <tUSD-amount>",
  order:
    "order <sell-ada|sell-usd> <amount> <start-price> <end-price> <decay-minutes> <expiry-minutes> [max-fee-bps=30] [parts=1] [stagger-minutes=10]",
  orders: "orders",
  cancel: "cancel <txhash#index>...",
  settle: "settle <price> <txhash#index[:amount]>...",
  solver: "solver",
};

class UsageError extends Error {}

function usage(command: string): never {
  throw new UsageError(`usage: ${USAGE[command]}`);
}

/** A positive decimal (6 places) as fixed-point, or a usage error. */
function decimalArg(command: string, text: string | undefined): bigint {
  if (text === undefined) usage(command);
  try {
    const value = parsePrice(text);
    if (value <= 0n) usage(command);
    return value;
  } catch {
    usage(command);
  }
}

function intArg(command: string, text: string | undefined, fallback?: number): number {
  if (text === undefined && fallback !== undefined) return fallback;
  const value = Number(text);
  if (text === undefined || !Number.isSafeInteger(value) || value < 0) usage(command);
  return value;
}

function refArg(command: string, text: string): { txHash: string; outputIndex: number; amount?: bigint } {
  const match = /^([0-9a-f]{64})#(\d+)(?::([\d.]+))?$/.exec(text);
  if (!match) usage(command);
  return {
    txHash: match[1]!,
    outputIndex: Number(match[2]),
    amount: match[3] === undefined ? undefined : decimalArg(command, match[3]),
  };
}

function requireEnv(): KlokEnv {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build-on-chain (project root)");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}. See .env.example.`);
  }
  return env.env;
}

function requireDeployment(env: KlokEnv): KlokDeployment {
  const path = deploymentPath(deploymentName(env));
  const deployment = loadDeployment(path);
  if (deployment === null) {
    throw new Error(`No deployment record at ${path}. Deploy first: just -f off-chain/Justfile deploy`);
  }
  return deployment;
}

async function connect() {
  const env = requireEnv();
  return { env, ...(await createKlokFromEnv({ env, deployment: requireDeployment(env) })) };
}

async function signSubmitWait(
  built: { sign(): Promise<unknown>; submit(): Promise<unknown>; txHash: string },
  provider: Parameters<typeof waitForTx>[0],
  address?: string,
): Promise<string> {
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  return built.txHash;
}

async function status(): Promise<void> {
  const env = loadEnv();
  console.log(`Network: ${env.ok ? deploymentName(env.env) : (process.env.CARDANO_NETWORK ?? "preview")}`);
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Build the on-chain component first: just build-on-chain");
    return;
  }
  const { klok, testStable } = getBundledValidators();
  console.log(`Bundled blueprint: klok ${klok.length / 2} bytes, test_stable ${testStable.length / 2} bytes`);
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  const path = deploymentPath(deploymentName(env.env));
  const deployment = loadDeployment(path);
  if (deployment === null) {
    console.log(`Environment ready. No deployment at ${path}; create one with: just -f off-chain/Justfile deploy`);
    return;
  }
  const { klok: k, settings } = await createKlokFromEnv({ env: env.env, deployment });
  console.log(`Order address: ${deployment.orderAddress}`);
  try {
    const { params, pending } = await settings.read();
    console.log(`Settings: paused=${params.paused} fee=${params.feeBps} bps treasury=${params.treasury}`);
    if (pending) console.log(`  pending: ${JSON.stringify(pending, (_, v) => (typeof v === "bigint" ? Number(v) : v))}`);
    console.log(`Open orders: ${(await k.listOrders()).length}`);
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

async function deploy(args: string[]): Promise<void> {
  const feeBps = BigInt(intArg("deploy", args[0], 5));
  const applyDelay = intArg("deploy", args[2], 0);
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "100000")) console.log("Funded the wallet from the devnet faucet.");
  const network = await resolveNetwork(env, provider);
  const treasury = args[1] || address;

  const launch = await launchSettings({
    provider,
    wallet,
    network,
    applyDelay,
    params: { paused: false, feeBps, treasury },
  });
  console.log(`Settings launched: ${await signSubmitWait(launch.built, provider, address)}`);

  const name = deploymentName(env);
  let deployment = deriveDeployment({ network: name, networkId: env.networkId, settings: launch.deployment, treasury });
  const path = deploymentPath(name);
  saveDeployment(deployment, path);

  const klok = new Klok({ provider, network, wallet, deployment });
  console.log(`Settlement credential registered: ${await signSubmitWait(await klok.registerCredential(), provider, address)}`);
  const publish = await klok.publishReferenceScript();
  const refTx = await signSubmitWait(publish, provider, address);
  const ref = publish.outputs.find((o) => o.label === "ref");
  deployment = { ...deployment, referenceScript: { txHash: refTx, outputIndex: ref?.outputIndex ?? 0 } };
  saveDeployment(deployment, path);
  console.log(`Reference script published: ${refTx}`);
  console.log(`Deployment written to ${path}`);
}

async function setParams(change: { paused?: boolean; feeBps?: bigint }): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const state = await settings.read();
  const next = { ...state.params, ...change };
  if (JSON.stringify(next, big) === JSON.stringify(state.params, big) && state.pending === null) {
    console.log("Settings already hold that value; nothing to do.");
    return;
  }
  let applyAfter: number;
  if (state.pending && JSON.stringify(state.pending.params, big) === JSON.stringify(next, big)) {
    applyAfter = state.pending.applyAfter;
    console.log("That value is already proposed; applying it.");
  } else {
    const proposal = await settings.propose(next, { ttlMs: env("PROPOSE_TTL_MS", PROPOSE_TTL_MS) });
    console.log(`Proposed: ${await signSubmitWait(proposal.built, provider, address)}`);
    applyAfter = proposal.applyAfter;
  }
  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);
  console.log(`Applied: ${await signSubmitWait(await settings.apply(), provider, address)}`);
}

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

function env(key: string, fallback: number): number {
  const value = Number(process.env[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

async function mintStable(args: string[]): Promise<void> {
  const amount = decimalArg("mint", args[0]);
  const { klok, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10000");
  console.log(`Minted ${formatPrice(amount)} tUSD: ${await signSubmitWait(await klok.mintStable(amount), provider, address)}`);
}

async function order(args: string[]): Promise<void> {
  const side = args[0];
  if (side !== "sell-ada" && side !== "sell-usd") usage("order");
  const amount = decimalArg("order", args[1]);
  const startPrice = decimalArg("order", args[2]);
  const endPrice = decimalArg("order", args[3]);
  const decayMin = intArg("order", args[4]);
  const expiryMin = intArg("order", args[5]);
  const maxFeeBps = BigInt(intArg("order", args[6], 30));
  const parts = intArg("order", args[7], 1);
  const staggerMin = intArg("order", args[8], 10);
  if (parts < 1 || expiryMin <= decayMin) usage("order");

  const { klok, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  await topupOnDevnet(provider, address, "10000");
  const request = humanOrder({
    side,
    amount,
    startPrice,
    endPrice,
    now: BigInt(await chainTime(provider)),
    decayMs: BigInt(decayMin) * 60_000n,
    expiryMs: BigInt(expiryMin) * 60_000n,
    maxFeeBps,
    stable: klok.deployment.stablecoin,
  });
  const built =
    parts === 1
      ? await klok.createOrder(request)
      : await klok.createSeries(request, parts, BigInt(staggerMin) * 60_000n);
  const txHash = await signSubmitWait(built, provider, address);
  console.log(`Created ${parts} order(s): ${txHash}`);
}

async function orders(): Promise<void> {
  const { klok, provider } = await connect();
  const now = BigInt(await chainTime(provider));
  for (const o of await klok.listOrders()) {
    const sellsAda = o.order.sell.policy === "";
    const l = orderLimit(o.order, now);
    // Show every limit in tUSD per ADA.
    const price = sellsAda ? (l * PRICE_SCALE) / o.order.priceDenom : (PRICE_SCALE * o.order.priceDenom) / l;
    console.log(
      `${o.utxo.input.txHash}#${o.utxo.input.outputIndex}  ${sellsAda ? "sell ADA " : "sell tUSD"}  ` +
        `${formatPrice(o.available)}  limit ${formatPrice(price)} tUSD/ADA  ` +
        `expires ${new Date(Number(o.order.expiry)).toISOString()}`,
    );
  }
}

async function cancel(args: string[]): Promise<void> {
  if (args.length === 0) usage("cancel");
  const refs = args.map((a) => refArg("cancel", a));
  const { klok, provider, wallet } = await connect();
  const utxos: UTxO[] = [];
  for (const ref of refs) {
    const [utxo] = await provider.fetchUTxOs(ref.txHash, ref.outputIndex);
    if (!utxo) throw new Error(`${ref.txHash}#${ref.outputIndex} not found`);
    utxos.push(utxo);
  }
  const txHash = await signSubmitWait(await klok.cancel(utxos), provider, await wallet.getChangeAddress());
  console.log(`Cancelled ${utxos.length} order(s): ${txHash}`);
}

async function settle(args: string[]): Promise<void> {
  const price = decimalArg("settle", args[0]);
  if (args.length < 2) usage("settle");
  const refs = args.slice(1).map((a) => refArg("settle", a));
  const { klok, settings, provider, wallet } = await connect();
  const open = await klok.listOrders();
  const fills = refs.map((ref) => {
    const o = open.find((x) => x.utxo.input.txHash === ref.txHash && x.utxo.input.outputIndex === ref.outputIndex);
    if (!o) throw new Error(`${ref.txHash}#${ref.outputIndex} is not an open order`);
    return { utxo: o.utxo, order: o.order, amount: ref.amount ?? o.available };
  });
  const { params } = await settings.read();
  const now = await chainTime(provider);
  const built = await klok.settle({
    fills,
    clearing: { base: ADA, quote: klok.deployment.stablecoin, priceNum: price, priceDen: PRICE_SCALE },
    feeBps: params.feeBps,
    treasury: params.treasury,
    validFrom: now,
    validUntil: now + 120_000,
  });
  console.log(`Settled ${fills.length} order(s): ${await signSubmitWait(built, provider, await wallet.getChangeAddress())}`);
}

/** The solver's reference price source from SOLVER_PRICE or SOLVER_TICKER_URL. */
function priceSource(): PriceSource {
  const fixed = (process.env.SOLVER_PRICE ?? "").trim();
  if (fixed) return fixedPrice(parsePrice(fixed));
  const url = (process.env.SOLVER_TICKER_URL ?? "").trim();
  if (url) return tickerPrice(url);
  throw new Error("Set SOLVER_PRICE (a number) or SOLVER_TICKER_URL (see .env.example)");
}

async function solver(): Promise<void> {
  const { klok, settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();
  const marginBps = BigInt(env("SOLVER_MARGIN_BPS", 50));
  const maxBatch = env("SOLVER_MAX_BATCH", 10);
  const name = (process.env.SOLVER_NAME ?? "solver").trim();
  console.log(`[${name}] ${address} margin ${marginBps} bps, batch cap ${maxBatch}`);
  await runSolver(
    {
      klok,
      settings,
      price: priceSource(),
      config: { base: ADA, quote: klok.deployment.stablecoin, marginBps, maxBatch },
      now: () => chainTime(provider),
      confirm: (txHash) => waitForTx(provider, txHash),
      log: (line) => console.log(`${new Date().toISOString()} [${name}] ${line}`),
    },
    env("SOLVER_INTERVAL_MS", 10_000),
  );
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      return status();
    case "deploy":
      return deploy(args);
    case "pause":
      return setParams({ paused: true });
    case "unpause":
      return setParams({ paused: false });
    case "set-fee": {
      const fee = intArg("set-fee", args[0]);
      return setParams({ feeBps: BigInt(fee) });
    }
    case "mint":
      return mintStable(args);
    case "order":
      return order(args);
    case "orders":
      return orders();
    case "cancel":
      return cancel(args);
    case "settle":
      return settle(args);
    case "solver":
      return solver();
    default:
      console.log("Commands:");
      for (const line of Object.values(USAGE)) console.log(`  ${line}`);
      if (command !== "help") process.exitCode = 1;
  }
}

if (process.argv[1]?.endsWith("cli.ts") || process.argv[1]?.endsWith("cli.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}

