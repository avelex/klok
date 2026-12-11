import {
  applyCborEncoding,
  applyParamsToScript,
  type BuiltTx,
  certificate,
  customNetwork,
  type Data,
  deserializeAddress,
  guard,
  message,
  mConStr0,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  type OutputPart,
  type Payer,
  type PlutusScript,
  type PlutusScriptInput,
  referenceInput,
  resolveScriptHash,
  spend,
  stringToHex,
  TxBuilder,
  type TxPart,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";

import {
  ADA,
  addAsset,
  type Asset,
  available,
  CANCEL,
  type Clearing,
  clearingData,
  decodeOrder,
  getBundledValidators,
  MAX_PROTOCOL_FEE_BPS,
  type OrderDatum,
  orderData,
  type OutRef,
  outRefData,
  owed,
  protocolFee,
  rate,
  SETTLE,
  termsProblem,
  toValue,
  unitOf,
  type Value,
} from "./klok.js";
import {
  findSettingsUtxo,
  type KlokProvider,
  type SettingsDeployment,
  type SettingsRef,
  settingsRefFor,
} from "./settings.js";

// Transaction builders for klok (spec/klok.md §7). No Node-only dependencies:
// a frontend builds the same transactions with its own wallet.

export const LANGUAGE_VERSION = "V3" as const;

/** The test stablecoin's asset name. */
export const STABLE_NAME = stringToHex("tUSD");

/** Lovelace kept in an order that is never for sale, unless the caller says otherwise. */
export const DEFAULT_DEPOSIT = 3_000_000n;

/** Lovelace that rides along a treasury output whose fee is in tokens or too small. */
const MIN_TREASURY_LOVELACE = 2_000_000n;

/**
 * A deployment of klok on one network: everything a solver, the CLI or the
 * frontend needs. Written to `deployments/<network>.json` at the project root.
 */
export type KlokDeployment = {
  network: string;
  settings: SettingsDeployment;
  settingsPolicyId: string;
  settingsAddress: string;
  scriptHash: string;
  orderAddress: string;
  rewardAddress: string;
  /** The UTxO holding the klok script as a reference script, once published. */
  referenceScript: OutRef | null;
  stablecoin: Asset;
  treasury: string;
};

/**
 * A local devnet as a Mesh network: it restarts with a new genesis, so its
 * slot clock is read from the chain: slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and the start from
 * the latest block's time and slot.
 */
export async function devnetFromChain(fetcher: KlokProvider): Promise<NetworkInput> {
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await fetcher.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await fetcher.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({ name: "devnet", magic, systemStart: time * 1000 - slot * slotLengthMs, slotLengthMs, epochLength });
}

/**
 * Send `dmtr-api-key` with every request of a Blockfrost-compatible provider
 * given by URL. Mesh's BlockfrostProvider takes no headers in URL mode, so the
 * header is set on its HTTP client.
 */
export function withApiKey<P extends object>(provider: P, apiKey?: string): P {
  const client = (provider as unknown as { _axiosInstance?: { defaults: { headers: { common: Record<string, string> } } } })._axiosInstance;
  if (apiKey && client) client.defaults.headers.common["dmtr-api-key"] = apiKey;
  return provider;
}

/** The klok script bound to a Settings instance. */
export function klokScriptFor(settings: SettingsRef): PlutusScript {
  const { klok } = getBundledValidators();
  return {
    code: applyParamsToScript(klok, [settings.policyId, settings.tokenName]),
    version: LANGUAGE_VERSION,
  };
}

/** The open test stablecoin policy. */
export function stableScript(): PlutusScript {
  return { code: applyCborEncoding(getBundledValidators().testStable), version: LANGUAGE_VERSION };
}

/** Derive a deployment record from a Settings deployment. Pure. */
export function deriveDeployment(input: {
  network: string;
  networkId: number;
  settings: SettingsDeployment;
  treasury: string;
  referenceScript?: OutRef | null;
}): KlokDeployment {
  const ref = settingsRefFor(input.settings, input.networkId);
  const script = klokScriptFor(ref);
  const builder = new TxBuilder({
    network: input.networkId === 1 ? "mainnet" : "preprod",
  });
  const stable = stableScript();
  return {
    network: input.network,
    settings: input.settings,
    settingsPolicyId: ref.policyId,
    settingsAddress: ref.address,
    scriptHash: resolveScriptHash(script.code, script.version),
    orderAddress: builder.scriptAddress(script),
    rewardAddress: builder.rewardAddress(script),
    referenceScript: input.referenceScript ?? null,
    stablecoin: { policy: resolveScriptHash(stable.code, stable.version), name: STABLE_NAME },
    treasury: input.treasury,
  };
}

/** What an owner asks for; the builder fills in owner, payout and deposit. */
export type OrderRequest = {
  sell: Asset;
  buy: Asset;
  /** Amount for sale, in sell units. */
  amount: bigint;
  priceStart: bigint;
  priceMin: bigint;
  priceDenom: bigint;
  decayStart: bigint;
  decayEnd: bigint;
  expiry: bigint;
  maxFeeBps: bigint;
  minFill: bigint;
  deposit?: bigint;
};

/** An order on chain. */
export type OpenOrder = { utxo: UTxO; order: OrderDatum; value: Value; available: bigint };

/** One order in a settlement, filled by `amount` sell units (all of it: whole fill). */
export type Fill = { utxo: UTxO; order: OrderDatum; amount: bigint };

export type SettlementOutput = {
  kind: "payout" | "remainder" | "treasury";
  address: string;
  value: Value;
  datum: Data | null;
};

/**
 * The outputs a settlement must make (spec R21–R27), from the math module.
 * Pure: the unit tests check it, and `Klok.settle` turns it into parts.
 */
export function settlementOutputs(
  fills: Fill[],
  clearing: Clearing,
  feeBps: bigint,
  treasury: string,
): SettlementOutput[] {
  const outs: SettlementOutput[] = [];
  let fees: Value = {};
  for (const { utxo, order, amount } of fills) {
    const r = rate(order.sell, order.buy, clearing);
    if (r === null) throw new Error(`order ${refOf(utxo)} does not trade the declared pair`);
    const [rN, rD] = r;
    const input = toValue(utxo.output.amount);
    const avail = available(input, order);
    if (amount <= 0n || amount > avail)
      throw new Error(`fill ${amount} of order ${refOf(utxo)} is outside (0, ${avail}]`);
    const pay = owed(amount, rN, rD, order.maxFeeBps);
    const ref = { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex };
    const unsold = addAsset(input, order.sell, -amount);
    if (amount === avail) {
      outs.push({
        kind: "payout",
        address: order.payout,
        value: addAsset(unsold, order.buy, pay),
        datum: outRefData(ref),
      });
    } else {
      outs.push({
        kind: "payout",
        address: order.payout,
        value: { [unitOf(order.buy)]: pay },
        datum: outRefData(ref),
      });
      outs.push({
        kind: "remainder",
        address: utxo.output.address,
        value: unsold,
        datum: orderData({ ...order, prevInput: ref }),
      });
    }
    fees = addAsset(fees, order.buy, protocolFee(amount, rN, rD, feeBps));
  }
  if (Object.keys(fees).length > 0) {
    const lovelace = fees.lovelace ?? 0n;
    outs.push({
      kind: "treasury",
      address: treasury,
      value: { ...fees, lovelace: lovelace > MIN_TREASURY_LOVELACE ? lovelace : MIN_TREASURY_LOVELACE },
      datum: null,
    });
  }
  return outs;
}

const refOf = (u: UTxO) => `${u.input.txHash}#${u.input.outputIndex}`;

/** Mesh value input from a value by unit; without lovelace the output holds the minimum. */
const valueInput = (v: Value) => ({ ...v }) as { lovelace?: bigint } & Record<string, bigint>;

export type KlokInput = {
  provider: KlokProvider;
  network: NetworkInput;
  /** Pays, gets the change and signs: a wallet, or a snapshot for an unsigned build. */
  wallet: Payer;
  deployment: KlokDeployment;
};

/** klok on one network, driven by one wallet. */
export class Klok {
  readonly deployment: KlokDeployment;
  readonly script: PlutusScript;
  readonly settings: SettingsRef;
  readonly networkId: number;
  private readonly provider: KlokProvider;
  private readonly wallet: Payer;
  readonly builder: TxBuilder;

  constructor(input: KlokInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId;
    this.settings = settingsRefFor(input.deployment.settings, this.networkId);
    this.script = klokScriptFor(this.settings);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The klok script: from its reference UTxO once published, else attached. */
  private scriptInput(): PlutusScriptInput {
    const ref = this.deployment.referenceScript;
    return ref
      ? { reference: ref, scriptHash: this.deployment.scriptHash, version: LANGUAGE_VERSION }
      : this.script;
  }

  private build(parts: TxPart[]): Promise<BuiltTx> {
    return this.builder.build(parts, { payer: this.wallet });
  }

  /** Register the klok stake credential, so settlement can run as a zero withdrawal. */
  registerCredential(): Promise<BuiltTx> {
    return this.build([
      certificate.stakeRegistration({
        stake: { type: "SCRIPT", value: this.deployment.scriptHash },
        witness: { plutus: this.script, redeemer: { data: mConStr0([]) } },
      }),
    ]);
  }

  /**
   * Publish the klok script as a reference script. The output sits at the klok
   * address with no datum: no handler accepts spending it, so it stays forever.
   */
  publishReferenceScript(): Promise<BuiltTx> {
    return this.build([
      output({ address: this.deployment.orderAddress, value: {}, scriptRef: this.script, label: "ref" }),
    ]);
  }

  /** Mint `amount` test stablecoin to the wallet. */
  async mintStable(amount: bigint): Promise<BuiltTx> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const unit = unitOf(this.deployment.stablecoin);
    return this.build([
      mint.plutus({ script: stableScript(), redeemer: { data: mConStr0([]) }, assets: { [STABLE_NAME]: amount } }),
      output({ address: changeAddress, value: { [unit]: amount } }),
    ]);
  }

  /** The order datum for a request by this wallet (owner key, payout to the change address). */
  async orderFor(request: OrderRequest): Promise<OrderDatum> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    const { pubKeyHash } = deserializeAddress(changeAddress);
    const order: OrderDatum = {
      owner: { type: "key", hash: pubKeyHash },
      payout: changeAddress,
      sell: request.sell,
      buy: request.buy,
      priceStart: request.priceStart,
      priceMin: request.priceMin,
      priceDenom: request.priceDenom,
      decayStart: request.decayStart,
      decayEnd: request.decayEnd,
      expiry: request.expiry,
      maxFeeBps: request.maxFeeBps,
      minFill: request.minFill,
      deposit: request.deposit ?? DEFAULT_DEPOSIT,
      prevInput: null,
    };
    const problem = termsProblem(order, request.amount);
    if (problem !== null) throw new Error(`Refusing to create the order: ${problem}`);
    return order;
  }

  /** Create orders in one transaction: one output per request. */
  async createOrders(requests: OrderRequest[]): Promise<BuiltTx> {
    const parts: OutputPart[] = [];
    for (const [i, request] of requests.entries()) {
      const order = await this.orderFor(request);
      parts.push(
        output({
          address: this.deployment.orderAddress,
          value: valueInput(orderValue(order, request.amount)),
          datum: { type: "inline", data: orderData(order) },
          label: `order${i}`,
        }),
      );
    }
    return this.build(parts);
  }

  createOrder(request: OrderRequest): Promise<BuiltTx> {
    return this.createOrders([request]);
  }

  /**
   * Create a series: `request.amount` split into `parts` orders, each part's
   * decay window starting `staggerMs` after the previous one's.
   */
  createSeries(request: OrderRequest, parts: number, staggerMs: bigint): Promise<BuiltTx> {
    return this.createOrders(seriesRequests(request, parts, staggerMs));
  }

  /** Cancel orders owned by this wallet's key; their value returns as change. */
  async cancel(utxos: UTxO[]): Promise<BuiltTx> {
    const parts: TxPart[] = [];
    for (const utxo of utxos) {
      const order = decodeOrder(utxo.output.plutusData, this.networkId);
      if (order === null) throw new Error(`${refOf(utxo)} is not a klok order`);
      if (order.owner.type !== "key")
        throw new Error(`${refOf(utxo)} is owned by a script; run that script to cancel it`);
      parts.push(spend.plutus({ utxo, script: this.scriptInput(), redeemer: { data: CANCEL } }));
      parts.push(guard.pubKey({ keyHash: order.owner.hash }));
    }
    return this.build(dedupeGuards(parts));
  }

  /** Every order at the klok address, with its decoded datum. */
  async listOrders(): Promise<OpenOrder[]> {
    const utxos = await this.provider.fetchAddressUTxOs(this.deployment.orderAddress);
    const orders: OpenOrder[] = [];
    for (const utxo of utxos) {
      const order = decodeOrder(utxo.output.plutusData, this.networkId);
      if (order === null) continue;
      const value = toValue(utxo.output.amount);
      orders.push({ utxo, order, value, available: available(value, order) });
    }
    return orders;
  }

  /** The Settings UTxO, or an error naming how to create it. */
  async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) throw new Error(`Settings UTxO not found at ${this.settings.address}`);
    return utxo;
  }

  /**
   * The latest settlements at the order address, newest first, read through
   * the provider's Blockfrost-style API. Each settlement names its clearing
   * price in a CIP-20 message; the orders come from the inputs' datums.
   */
  async recentSettlements(count = 10): Promise<Settlement[]> {
    const { orderAddress } = this.deployment;
    const txs: { tx_hash: string; block_time: number }[] = await this.provider.get(
      `addresses/${orderAddress}/transactions?order=desc&count=${count * 3}`,
    );
    const found: Settlement[] = [];
    for (const { tx_hash, block_time } of txs) {
      if (found.length >= count) break;
      const meta: { label: string; json_metadata: { msg?: unknown } }[] = await this.provider
        .get(`txs/${tx_hash}/metadata`)
        .catch(() => []);
      const price = parseSettlementMessage(meta.find((m) => m.label === "674")?.json_metadata?.msg);
      if (price === null) continue;
      const utxos: {
        inputs: { address: string; tx_hash: string; output_index: number; inline_datum: string | null; collateral?: boolean; reference?: boolean }[];
      } = await this.provider.get(`txs/${tx_hash}/utxos`);
      const scaled = (price[0] * SCALE) / price[1];
      const orders: SettledOrder[] = [];
      let solver = "";
      for (const input of utxos.inputs) {
        if (input.collateral || input.reference) continue;
        if (input.address !== orderAddress) {
          solver ||= input.address;
          continue;
        }
        const order = decodeOrder(input.inline_datum ?? undefined, this.networkId);
        if (order === null) continue;
        orders.push({
          ref: { txHash: input.tx_hash, outputIndex: input.output_index },
          order,
          improvement: improvement(order, scaled, { policy: "", name: "" }),
        });
      }
      found.push({ txHash: tx_hash, time: block_time * 1000, price: scaled, solver, orders });
    }
    return found;
  }

  /**
   * Settle `fills` at one clearing price, valid in `[validFrom, validUntil]`
   * (POSIX ms). Limits are checked on chain at the slot `validFrom` rounds up
   * to, so a limit computed at `validFrom` is never too low.
   */
  async settle(input: {
    fills: Fill[];
    clearing: Clearing;
    feeBps: bigint;
    treasury: string;
    validFrom: number;
    validUntil: number;
  }): Promise<BuiltTx> {
    if (input.feeBps > MAX_PROTOCOL_FEE_BPS) throw new Error("fee rate above the cap");
    const outs = settlementOutputs(input.fills, input.clearing, input.feeBps, input.treasury);
    const script = this.scriptInput();
    const parts: TxPart[] = [
      ...input.fills.map(({ utxo }) =>
        spend.plutus({ utxo, script, redeemer: { data: SETTLE } }),
      ),
      withdrawal.plutus({ amount: 0n, script, redeemer: { data: clearingData(input.clearing) } }),
      referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
      validity({ from: input.validFrom, until: input.validUntil }),
      // CIP-20 message so explorers and the settlement feed show the price.
      message({ text: settlementMessage(input.clearing) }),
      ...outs.map((o, i) =>
        output({
          address: o.address,
          value: valueInput(o.value),
          datum: o.datum === null ? undefined : { type: "inline", data: o.datum },
          label: `${o.kind}${i}`,
        }),
      ),
    ];
    return this.build(parts);
  }
}

/** The CIP-20 lines a settlement carries: its clearing price as an exact fraction. */
export const settlementMessage = (c: Clearing): string[] => [
  "klok settlement",
  `price ${c.priceNum}/${c.priceDen}`,
];

/** The clearing price a settlement message states, as `[num, den]`, or null. */
export function parseSettlementMessage(lines: unknown): [bigint, bigint] | null {
  if (!Array.isArray(lines) || lines[0] !== "klok settlement") return null;
  const match = /^price (\d+)\/(\d+)$/.exec(String(lines[1] ?? ""));
  return match ? [BigInt(match[1]!), BigInt(match[2]!)] : null;
}

/** One settled order in the feed. */
export type SettledOrder = {
  ref: OutRef;
  order: OrderDatum;
  /** Clearing price minus the order's worst price, in quote per base, scaled by 10^6. */
  improvement: bigint;
};

/** A settlement read back from the chain. */
export type Settlement = {
  txHash: string;
  time: number;
  /** Clearing price in quote per base, scaled by 10^6. */
  price: bigint;
  solver: string;
  orders: SettledOrder[];
};

/**
 * How far the clearing price beat an order's worst acceptable price, both in
 * quote per base scaled by 10^6: above the minimum for a base seller, below
 * the maximum for a quote seller.
 */
export function improvement(order: OrderDatum, price: bigint, base: Asset): bigint {
  return order.sell.policy === base.policy && order.sell.name === base.name
    ? price - (order.priceMin * SCALE) / order.priceDenom
    : (SCALE * order.priceDenom) / order.priceMin - price;
}

/** The value an order holds: the amount for sale plus the deposit. */
export function orderValue(order: OrderDatum, amount: bigint): Value {
  return order.sell.policy === ""
    ? { lovelace: amount + order.deposit }
    : { lovelace: order.deposit, [unitOf(order.sell)]: amount };
}

const SCALE = 1_000_000n;

/**
 * An order request from human prices in quote per base (tUSD per ADA), the
 * way the CLI and the frontend take them. Selling the quote asset, a limit is
 * in base per quote: the inverse of the price.
 */
export function humanOrder(input: {
  side: "sell-ada" | "sell-usd";
  amount: bigint;
  startPrice: bigint;
  endPrice: bigint;
  now: bigint;
  decayMs: bigint;
  expiryMs: bigint;
  maxFeeBps: bigint;
  stable: Asset;
}): OrderRequest {
  const { side, amount, startPrice, endPrice, now } = input;
  // Selling tUSD, a limit is in ADA per tUSD: the inverse of the price.
  const invert = (p: bigint) => (SCALE * SCALE) / p;
  return {
    sell: side === "sell-ada" ? ADA : input.stable,
    buy: side === "sell-ada" ? input.stable : ADA,
    amount,
    priceStart: side === "sell-ada" ? startPrice : invert(startPrice),
    priceMin: side === "sell-ada" ? endPrice : invert(endPrice),
    priceDenom: SCALE,
    decayStart: now,
    decayEnd: now + input.decayMs,
    expiry: now + input.expiryMs,
    maxFeeBps: input.maxFeeBps,
    minFill: amount / 10n > 0n ? amount / 10n : 1n,
  };
}

/** Split a request into `parts` requests with staggered decay windows. */
export function seriesRequests(
  request: OrderRequest,
  parts: number,
  staggerMs: bigint,
): OrderRequest[] {
  if (!Number.isInteger(parts) || parts < 1) throw new Error("a series needs at least one part");
  const n = BigInt(parts);
  const each = request.amount / n;
  return Array.from({ length: parts }, (_, i) => {
    const shift = staggerMs * BigInt(i);
    return {
      ...request,
      // The last part takes the rounding rest.
      amount: i === parts - 1 ? request.amount - each * (n - 1n) : each,
      decayStart: request.decayStart + shift,
      decayEnd: request.decayEnd + shift,
      expiry: request.expiry + shift,
    };
  });
}

function dedupeGuards(parts: TxPart[]): TxPart[] {
  const seen = new Set<string>();
  return parts.filter((p) => {
    if (p.kind !== "guard") return true;
    const key = JSON.stringify(p);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

