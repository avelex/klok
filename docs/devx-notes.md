# Developer-experience notes

Friction and findings recorded while building klok with the `cardano-init` scaffold (Aiken v1.1.24, MeshJS 2.0.1, Yaci DevKit, contracts-library v0.1.0).

## Finding orders by script payment credential

Orders are meant to sit at the klok script's payment credential, optionally with the owner's stake credential, so ADA in an order can stay delegated. A solver then needs to list every UTxO whose payment credential is the script, whatever the stake part.

Spike result on a local Yaci DevKit devnet (Yaci Store indexer), two orders locked at `script payment + owner stake key`:

| Query to `GET /api/v1/addresses/{q}/utxos` | UTxOs returned |
|---|---|
| full base address (script + stake key) | 2 |
| bare script address (no stake part) | 0 |
| script hash in hex | 0 |
| `script1…` (CIP-5 bech32 of the script hash) | 0 |

Yaci Store answers by full address and by `addr_vkh` (key payment credential), but not by script payment credential. Demeter's Blockfrost-compatible API was not tested, because one indexer without the query is enough to rule it out for the MVP.

Decision: orders use the bare script address (no stake part). The validator still checks that a remainder goes back to the order's full address, so an order created at a staked address by another tool keeps its stake part; it just is not discovered by the reference solver.

## Settlement transaction shape with MeshJS 2.0.1

A transaction that spends several script inputs and runs the same script as a zero withdrawal builds and submits on Yaci with the parts API of `TxBuilder`, with no manual redeemer or budget work:

```ts
const script = { code: compiledCode, version: "V3" as const };

// once: register the script's stake credential (the publish handler runs)
certificate.stakeRegistration({
  stake: { type: "SCRIPT", value: scriptHash },
  witness: { plutus: script, redeemer: { data: mConStr0([]) } },
});

// settlement: N script inputs plus the withdraw-zero
...orders.map((utxo) => spend.plutus({ utxo, script, redeemer: { data: settleRedeemer } })),
withdrawal.plutus({ amount: 0n, script, redeemer: { data: batchRedeemer } }),
```

`builder.scriptAddress(script, { type: "KEY", value: stakeKeyHash })` gives a script address with a stake part. Redeemer data may also be a function of the final transaction (`(tx) => …`, with `tx.input(ref)` and `tx.output(label)`), which gives output indices without a second build if the validator ever needs them.

## Settings UTxO below the minimum ADA

`launchParts` in `@contracts-library/meshjs` 0.2.0 locks the settings NFT with 1.5 ADA unless `minUtxoLovelace` is given. A typed Settings value that holds an address (klok's treasury) needs about 1.52 ADA, so the default build fails with `output "settings": the output holds 1500000 lovelace, less than the 1512810 it needs`. `proposeParts` and `applyParts` then copy the input's value unchanged, and a datum carrying both a current and a pending value is larger still, so the launch amount has to cover the largest datum the instance will ever hold. klok launches with 3 ADA (`SETTINGS_LOVELACE` in `off-chain/src/settings.ts`).

## Propose window on a devnet

`PROPOSE_TTL_MS` (180 s) suits public networks, where a block can take 20 s or more, but makes every Settings change take more than three minutes on a devnet that forges a block per second. klok's `ProtocolSettings.propose` takes `ttlMs`, the devnet test uses 20 s, and the CLI reads `PROPOSE_TTL_MS` from the environment.

## Script execution budget of a settlement

The settlement benchmark (`spec/klok.md` §10) runs out of memory at 24 orders well before the 16 KiB size limit (5.4 KiB at 23 orders). Memory grows faster than linearly because every order scans the outputs and every settle-spend looks up its own input. MeshJS reports the overrun clearly at build time (`the scripts need 17483997 memory and 8197592833 steps, more than the 16500000 …`), which made the limit cheap to find.

## Provider errors hidden in Node

`@meshsdk/provider`'s `parseHttpError` checks `error.request instanceof XMLHttpRequest`. In Node there is no `XMLHttpRequest`, so a request that got no response (wrong host, DNS failure, refused connection) surfaces as `ReferenceError: XMLHttpRequest is not defined` instead of the network error. With a stub class defined the original error comes through. A Blockfrost project id without its network prefix (`preprod…`) fails this way, because the provider derives the host from the prefix.
