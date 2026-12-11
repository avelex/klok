import type { KlokDeployment } from "klok-off-chain";

declare const __INDEXER_URL__: string;
declare const __YACI_ADMIN_URL__: string;

// Deployment records written by `just -f off-chain/Justfile deploy`.
const records = import.meta.glob("../../deployments/*.json", {
  eager: true,
  import: "default",
}) as Record<string, KlokDeployment>;

export type Config =
  | {
      ok: true;
      chain: { kind: "yaci"; url: string; adminUrl: string } | { kind: "demeter"; url: string; apiKey: string };
      deployment: KlokDeployment;
      demoMnemonic: string[] | null;
    }
  | { ok: false; title: string; detail: string };

export function readConfig(): Config {
  const indexerUrl = __INDEXER_URL__.trim();
  const name = indexerUrl ? "devnet" : "preprod";
  const key = (import.meta.env.VITE_DEMETER_API_KEY ?? "").trim();
  if (!indexerUrl && !key) {
    return {
      ok: false,
      title: "VITE_DEMETER_API_KEY is not set",
      detail:
        "Copy frontend/.env.example to frontend/.env, set VITE_DEMETER_API_KEY to your Demeter key for Cardano preprod, and restart `just frontend`.",
    };
  }
  const deployment = records[`../../deployments/${name}.json`];
  if (!deployment) {
    return {
      ok: false,
      title: `No ${name} deployment found`,
      detail: `deployments/${name}.json is missing. Deploy klok with \`just -f off-chain/Justfile deploy\`, then reload.`,
    };
  }
  const mnemonic = (import.meta.env.VITE_DEMO_MNEMONIC ?? "").trim();
  const demoMnemonic = mnemonic ? mnemonic.split(/\s+/) : null;
  if (indexerUrl) {
    return {
      ok: true,
      chain: { kind: "yaci", url: indexerUrl, adminUrl: __YACI_ADMIN_URL__.trim() },
      deployment,
      demoMnemonic,
    };
  }
  return {
    ok: true,
    chain: { kind: "demeter", url: "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0", apiKey: key },
    deployment,
    demoMnemonic,
  };
}
