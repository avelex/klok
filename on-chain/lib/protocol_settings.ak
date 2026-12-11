use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}
use klok/types.{KlokParams, ProtocolSettings}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to launch and update it (`just -f off-chain/Justfile settings-init`,
// `pause`, `unpause`, `set-fee`).

/// Read the klok parameters from the transaction's reference input that holds
/// the settings NFT (spec R11). Fails if that reference input is missing or its
/// datum is not a `ProtocolSettings` value. `settings_policy` and
/// `settings_token_name` come from validator parameters, never from a datum or
/// redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> KlokParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect ProtocolSettings { params }: ProtocolSettings = datum.current
  params
}
