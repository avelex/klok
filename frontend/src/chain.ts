import {
  BlockfrostProvider,
  type Cip30WalletApi,
  deserializeAddress,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";
import { devnetFromChain, Klok, type KlokDeployment, ProtocolSettings, withApiKey } from "klok-off-chain";

import type { Config } from "./config";

export type Provider = BlockfrostProvider | YaciProvider;

/** Who signs: a CIP-30 browser wallet or the demo mnemonic. */
export type Wallet = {
  label: string;
  payer: MeshWallet | Cip30WalletApi;
  address: string;
  keyHash: string;
};

export async function connectChain(config: Extract<Config, { ok: true }>): Promise<{
  provider: Provider;
  network: NetworkInput;
}> {
  if (config.chain.kind === "yaci") {
    const provider = config.chain.adminUrl
      ? new YaciProvider(config.chain.url, config.chain.adminUrl)
      : new YaciProvider(config.chain.url);
    return { provider, network: await devnetFromChain(provider) };
  }
  return { provider: withApiKey(new BlockfrostProvider(config.chain.url), config.chain.apiKey), network: "preprod" };
}

/** Read-only access: listing orders and settlements needs no wallet. */
export function viewer(provider: Provider, network: NetworkInput, deployment: KlokDeployment) {
  const payer = { changeAddress: deployment.treasury, utxos: [] };
  return {
    klok: new Klok({ provider, network, wallet: payer, deployment }),
    settings: new ProtocolSettings({ provider, network, wallet: payer as never, deployment: deployment.settings }),
  };
}

const keyHashOf = (address: string) => deserializeAddress(address).pubKeyHash;

export async function demoWallet(provider: Provider, words: string[]): Promise<Wallet> {
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { label: "Demo wallet", payer: wallet, address, keyHash: keyHashOf(address) };
}

type Cip30Entry = { name: string; icon: string; enable(): Promise<Cip30WalletApi> };

/** CIP-30 wallets injected into the page. */
export function browserWallets(): { id: string; name: string; icon: string }[] {
  const cardano = (window as unknown as { cardano?: Record<string, Cip30Entry> }).cardano ?? {};
  return Object.entries(cardano)
    .filter(([, w]) => typeof w?.enable === "function" && typeof w?.name === "string")
    .map(([id, w]) => ({ id, name: w.name, icon: w.icon }));
}

export async function enableBrowserWallet(id: string, deployment: KlokDeployment): Promise<Wallet> {
  const entry = (window as unknown as { cardano: Record<string, Cip30Entry> }).cardano[id]!;
  const api = await entry.enable();
  if ((await api.getNetworkId()) !== 0) throw new Error(`Switch ${entry.name} to a test network`);
  const builder = new Klok({ provider: undefined as never, network: "preprod", wallet: api, deployment }).builder;
  const { changeAddress } = await builder.readPayer(api);
  return { label: entry.name, payer: api, address: changeAddress, keyHash: keyHashOf(changeAddress) };
}

/** klok acting for a wallet. */
export const actor = (provider: Provider, network: NetworkInput, deployment: KlokDeployment, wallet: Wallet) =>
  new Klok({ provider, network, wallet: wallet.payer, deployment });
