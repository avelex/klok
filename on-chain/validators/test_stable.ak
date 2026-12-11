use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction, placeholder}

/// The test stablecoin (`tUSD`) for devnet and preprod. Open: anyone may mint
/// or burn any amount. It has no value; it only gives klok a second asset to
/// trade (spec §3.2).
validator test_stable {
  mint(_redeemer: Data, _policy_id: PolicyId, _tx: Transaction) {
    True
  }

  else(_) {
    fail
  }
}

test test_stable_mints() {
  test_stable.mint(Void, #"00", placeholder)
}
