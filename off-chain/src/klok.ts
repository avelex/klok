import {
  type Data,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  serializeAddressObj,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// klok's data and arithmetic, mirroring the validator (spec/klok.md §4, §5).
// Pure: no wallet, no network, no Node-only modules, so a browser frontend can
// import it. Every quantity is a bigint in the asset's smallest unit.

// ------------------------------------------------------------------------------
// Blueprint
// ------------------------------------------------------------------------------

/**
 * The CIP-57 blueprint produced by the on-chain `aiken build`. Only the fields
 * read here are named.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/** Compiled code of the validator whose title ends in `.<suffix>`. */
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

/** The klok validator and the test stablecoin policy, unparameterised. */
export function getBundledValidators(): { klok: string; testStable: string } {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(`just build-on-chain` from the project root), then the off-chain one.",
    );
  }
  return {
    klok: findValidator(bundledBlueprint, "klok.spend"),
    testStable: findValidator(bundledBlueprint, "test_stable.mint"),
  };
}

// ------------------------------------------------------------------------------
// Types
// ------------------------------------------------------------------------------

/** An asset class, hex encoded. ADA is `{ policy: "", name: "" }`. */
export type Asset = { policy: string; name: string };

export const ADA: Asset = { policy: "", name: "" };

/** The Mesh unit of an asset: "lovelace", or policy id + hex name. */
export const unitOf = (asset: Asset): string =>
  asset.policy === "" ? "lovelace" : asset.policy + asset.name;

export const sameAsset = (a: Asset, b: Asset): boolean =>
  a.policy === b.policy && a.name === b.name;

export type Credential = { type: "key" | "script"; hash: string };

export type OutRef = { txHash: string; outputIndex: number };

/** The order datum (spec §4.2). `payout` is a bech32 address. */
export type OrderDatum = {
  owner: Credential;
  payout: string;
  sell: Asset;
  buy: Asset;
  priceStart: bigint;
  priceMin: bigint;
  priceDenom: bigint;
  decayStart: bigint;
  decayEnd: bigint;
  expiry: bigint;
  maxFeeBps: bigint;
  minFill: bigint;
  deposit: bigint;
  prevInput: OutRef | null;
};

/** The withdraw redeemer: `priceNum / priceDen` quote units per base unit. */
export type Clearing = { base: Asset; quote: Asset; priceNum: bigint; priceDen: bigint };

/** Protocol parameters held in the Settings UTxO (spec §4.4). */
export type KlokParams = { paused: boolean; feeBps: bigint; treasury: string };

/** A value by Mesh unit. */
export type Value = Record<string, bigint>;

export const BPS = 10_000n;

/** The validator's cap on the protocol fee rate: 1%. */
export const MAX_PROTOCOL_FEE_BPS = 100n;

// ------------------------------------------------------------------------------
// Arithmetic (spec §5)
// ------------------------------------------------------------------------------

/** contracts_library/vesting/linear.vested_quantity: floored, never divides by zero. */
export function vestedQuantity(total: bigint, start: bigint, end: bigint, now: bigint): bigint {
  if (now <= start) return 0n;
  if (now >= end) return total;
  return (total * (now - start)) / (end - start);
}

/** The limit at time `t`, rounded up (the drop is floored). */
export function limit(
  priceStart: bigint,
  priceMin: bigint,
  decayStart: bigint,
  decayEnd: bigint,
  t: bigint,
): bigint {
  return priceStart - vestedQuantity(priceStart - priceMin, decayStart, decayEnd, t);
}

export const orderLimit = (order: OrderDatum, t: bigint): bigint =>
  limit(order.priceStart, order.priceMin, order.decayStart, order.decayEnd, t);

/** The order's rate `[r_n, r_d]` at the clearing price, or null for a foreign pair. */
export function rate(sell: Asset, buy: Asset, clearing: Clearing): [bigint, bigint] | null {
  if (sameAsset(sell, clearing.base) && sameAsset(buy, clearing.quote))
    return [clearing.priceNum, clearing.priceDen];
  if (sameAsset(sell, clearing.quote) && sameAsset(buy, clearing.base))
    return [clearing.priceDen, clearing.priceNum];
  return null;
}

export function meetsLimit(order: OrderDatum, rN: bigint, rD: bigint, t: bigint): boolean {
  return rN * (BPS - order.maxFeeBps) * order.priceDenom >= orderLimit(order, t) * rD * BPS;
}

/** `ceil(a / b)` for `a >= 0`, `b > 0`. */
export const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** The least payout for a fill of `f` sell units. */
export const owed = (f: bigint, rN: bigint, rD: bigint, maxFeeBps: bigint): bigint =>
  ceilDiv(f * rN * (BPS - maxFeeBps), rD * BPS);

/** The protocol fee for a fill of `f` sell units, in buy units. */
export const protocolFee = (f: bigint, rN: bigint, rD: bigint, feeBps: bigint): bigint =>
  ceilDiv(f * rN * feeBps, rD * BPS);

/** The amount for sale held by `value`: the sell asset, less the deposit when it is ADA. */
export function available(value: Value, order: OrderDatum): bigint {
  const held = value[unitOf(order.sell)] ?? 0n;
  return order.sell.policy === "" ? held - order.deposit : held;
}

/** R5: terms settlement accepts. */
export function wellFormed(order: OrderDatum): boolean {
  return termsProblem(order) === null;
}

/**
 * Why the builder refuses these terms (spec R5), or null. With `amount`, also
 * checks the amount for sale against the minimum fill.
 */
export function termsProblem(order: OrderDatum, amount?: bigint): string | null {
  if (order.priceDenom <= 0n) return `price denominator ${order.priceDenom} must be positive`;
  if (order.priceMin <= 0n) return `minimum price ${order.priceMin} must be positive`;
  if (order.priceStart < order.priceMin)
    return `start price ${order.priceStart} is below minimum price ${order.priceMin}`;
  if (order.decayEnd <= order.decayStart)
    return `decay end ${order.decayEnd} must be after decay start ${order.decayStart}`;
  if (order.expiry <= order.decayStart)
    return `expiry ${order.expiry} must be after decay start ${order.decayStart}`;
  if (sameAsset(order.sell, order.buy)) return "sell and buy assets must differ";
  if (order.maxFeeBps < 0n || order.maxFeeBps >= BPS)
    return `maximum fee ${order.maxFeeBps} bps must be in [0, 10000)`;
  if (order.minFill <= 0n) return `minimum fill ${order.minFill} must be positive`;
  if (order.deposit < 0n) return `deposit ${order.deposit} must not be negative`;
  if (amount !== undefined && amount < order.minFill)
    return `amount for sale ${amount} is below the minimum fill ${order.minFill}`;
  return null;
}

// ------------------------------------------------------------------------------
// Plutus data codecs
// ------------------------------------------------------------------------------

/** Plutus data as deserializeDatum returns it (the cardano-cli JSON shape). */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function constrOf(json: PlutusJson | undefined, arity: number): PlutusJson[] & { index: number } {
  const index = json?.constructor;
  if ((typeof index !== "number" && typeof index !== "bigint") || !Array.isArray(json?.fields))
    throw new Error("expected a constructor");
  if (json.fields.length !== arity) throw new Error("unexpected constructor arity");
  return Object.assign([...json.fields], { index: Number(index) });
}

function intOf(json: PlutusJson | undefined): bigint {
  if (typeof json?.int !== "number" && typeof json?.int !== "bigint")
    throw new Error("expected an integer");
  return BigInt(json.int);
}

function bytesOf(json: PlutusJson | undefined): string {
  if (typeof json?.bytes !== "string") throw new Error("expected bytes");
  return json.bytes;
}

export const boolData = (b: boolean): Data => (b ? mConStr1([]) : mConStr0([]));

function boolOf(json: PlutusJson | undefined): boolean {
  const c = constrOf(json, 0);
  if (c.index > 1) throw new Error("expected a Bool");
  return c.index === 1;
}

export const assetData = (a: Asset): Data => mConStr0([a.policy, a.name]);

function assetOf(json: PlutusJson | undefined): Asset {
  const [policy, name] = constrOf(json, 2);
  return { policy: bytesOf(policy), name: bytesOf(name) };
}

export const credentialData = (c: Credential): Data =>
  c.type === "key" ? mConStr0([c.hash]) : mConStr1([c.hash]);

function credentialOf(json: PlutusJson | undefined): Credential {
  const c = constrOf(json, 1);
  if (c.index > 1) throw new Error("expected a Credential");
  return { type: c.index === 0 ? "key" : "script", hash: bytesOf(c[0]) };
}

/** A bech32 address as a Plutus `Address`. */
export function addressData(bech32: string): Data {
  const a = deserializeAddress(bech32);
  const payment = a.pubKeyHash ? mConStr0([a.pubKeyHash]) : mConStr1([a.scriptHash]);
  const stake = a.stakeCredentialHash
    ? mConStr0([mConStr0([mConStr0([a.stakeCredentialHash])])])
    : a.stakeScriptCredentialHash
      ? mConStr0([mConStr0([mConStr1([a.stakeScriptCredentialHash])])])
      : mConStr1([]);
  return mConStr0([payment, stake]);
}

/** A Plutus `Address` as bech32. Pointer stake parts are refused. */
export function addressOf(json: PlutusJson | undefined, networkId: number): string {
  const [payment, stake] = constrOf(json, 2);
  credentialOf(payment);
  const stakeOpt = constrOf(stake, constrIndexOf(stake) === 0 ? 1 : 0);
  if (stakeOpt.index === 0) {
    const referenced = constrOf(stakeOpt[0], 1);
    if (referenced.index !== 0) throw new Error("pointer addresses are not supported");
    credentialOf(referenced[0]);
  }
  return serializeAddressObj(json as never, networkId);
}

function constrIndexOf(json: PlutusJson | undefined): number {
  const index = json?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : -1;
}

export const outRefData = (ref: OutRef): Data => mConStr0([ref.txHash, ref.outputIndex]);

function outRefOf(json: PlutusJson | undefined): OutRef {
  const [txHash, index] = constrOf(json, 2);
  return { txHash: bytesOf(txHash), outputIndex: Number(intOf(index)) };
}

const optionData = (x: Data | null): Data => (x === null ? mConStr1([]) : mConStr0([x]));

export function orderData(o: OrderDatum): Data {
  return mConStr0([
    credentialData(o.owner),
    addressData(o.payout),
    assetData(o.sell),
    assetData(o.buy),
    o.priceStart,
    o.priceMin,
    o.priceDenom,
    o.decayStart,
    o.decayEnd,
    o.expiry,
    o.maxFeeBps,
    o.minFill,
    o.deposit,
    optionData(o.prevInput && outRefData(o.prevInput)),
  ]);
}

/** Decode an order datum from Plutus JSON. Throws on anything else. */
export function orderOf(json: PlutusJson | undefined, networkId: number): OrderDatum {
  const f = constrOf(json, 14);
  if (f.index !== 0) throw new Error("expected an OrderDatum");
  const prev = constrOf(f[13], constrIndexOf(f[13]) === 0 ? 1 : 0);
  return {
    owner: credentialOf(f[0]),
    payout: addressOf(f[1], networkId),
    sell: assetOf(f[2]),
    buy: assetOf(f[3]),
    priceStart: intOf(f[4]),
    priceMin: intOf(f[5]),
    priceDenom: intOf(f[6]),
    decayStart: intOf(f[7]),
    decayEnd: intOf(f[8]),
    expiry: intOf(f[9]),
    maxFeeBps: intOf(f[10]),
    minFill: intOf(f[11]),
    deposit: intOf(f[12]),
    prevInput: prev.index === 0 ? outRefOf(prev[0]) : null,
  };
}

/** Decode an order from an inline datum's CBOR, or null if it is not one. */
export function decodeOrder(datumCbor: string | undefined, networkId: number): OrderDatum | null {
  if (!datumCbor) return null;
  try {
    return orderOf(deserializeDatum<PlutusJson>(datumCbor), networkId);
  } catch {
    return null;
  }
}

/** Spend redeemers. */
export const CANCEL: Data = mConStr0([]);
export const SETTLE: Data = mConStr1([]);

export const clearingData = (c: Clearing): Data =>
  mConStr0([assetData(c.base), assetData(c.quote), c.priceNum, c.priceDen]);

/** `ProtocolSettings { params: KlokParams { .. } }`. */
export const settingsValueData = (p: KlokParams): Data =>
  mConStr0([mConStr0([boolData(p.paused), p.feeBps, addressData(p.treasury)])]);

/** Decode a Settings `current`/`next` value. */
export function settingsValueOf(json: PlutusJson | undefined, networkId: number): KlokParams {
  const [params] = constrOf(json, 1);
  const [paused, feeBps, treasury] = constrOf(params, 3);
  return { paused: boolOf(paused), feeBps: intOf(feeBps), treasury: addressOf(treasury, networkId) };
}

// ------------------------------------------------------------------------------
// Values
// ------------------------------------------------------------------------------

/** Mesh `Asset[]` (as UTxOs carry it) to a value by unit. */
export function toValue(amount: { unit: string; quantity: string }[]): Value {
  const v: Value = {};
  for (const { unit, quantity } of amount) v[unit] = (v[unit] ?? 0n) + BigInt(quantity);
  return v;
}

/** `value` plus `quantity` of `asset`; zero entries are dropped. */
export function addAsset(value: Value, asset: Asset, quantity: bigint): Value {
  const unit = unitOf(asset);
  const out = { ...value, [unit]: (value[unit] ?? 0n) + quantity };
  if (out[unit] === 0n) delete out[unit];
  return out;
}
