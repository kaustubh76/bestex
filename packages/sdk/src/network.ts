import { Networks } from "@stellar/stellar-sdk";

export interface NetworkConfig {
  name: "testnet" | "mainnet";
  rpcUrl: string;
  passphrase: string;
  friendbotUrl?: string;
  horizonUrl: string;
  /** Base URL for human-readable tx/contract links. */
  explorer: string;
}

export const TESTNET: NetworkConfig = {
  name: "testnet",
  rpcUrl: process.env.BESTEX_RPC_URL ?? "https://soroban-testnet.stellar.org",
  passphrase: Networks.TESTNET,
  friendbotUrl: "https://friendbot.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  explorer: "https://stellar.expert/explorer/testnet",
};

export const MAINNET: NetworkConfig = {
  name: "mainnet",
  rpcUrl: process.env.BESTEX_MAINNET_RPC_URL ?? "https://mainnet.sorobanrpc.com",
  passphrase: Networks.PUBLIC,
  horizonUrl: "https://horizon.stellar.org",
  explorer: "https://stellar.expert/explorer/public",
};

export const txUrl = (net: NetworkConfig, hash: string) => `${net.explorer}/tx/${hash}`;
export const contractUrl = (net: NetworkConfig, id: string) => `${net.explorer}/contract/${id}`;
