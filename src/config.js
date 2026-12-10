/**
 * config.js — Centralized environment configuration.
 * BNB Chain (BSC) only. Chain ID 56.
 */

import 'dotenv/config';

const required = (key) => {
  const val = process.env[key];
  if (!val) throw new Error(`Missing env var: ${key}`);
  return val;
};

const optional = (key, fallback) => process.env[key] ?? fallback;

// --------------------------------------------------
// Core
// --------------------------------------------------
export const DRY_RUN = optional('DRY_RUN', 'true').toLowerCase() === 'true';
export const LOG_LEVEL = optional('LOG_LEVEL', 'info');

// --------------------------------------------------
// Blockchain — BNB Chain (BSC Mainnet, Chain ID 56)
// --------------------------------------------------
export const BSC_RPC_URL = optional('BSC_RPC_URL', 'https://bsc.meowrpc.com');
// RPCs de fallback en orden — el executor los rota al detectar fallas.
// NOTA: bsc-dataseed.binance.org y otros nodos públicos capan eth_sendRawTransaction
// en 16,777,216 gas. El invest mide ~23M → si el RPC primario capan, la TX nunca pasa.
// Solo poner RPCs sin cap como primarios (publicnode, drpc, 1rpc).
export const BSC_RPC_FALLBACKS = (optional('BSC_RPC_FALLBACKS', 'https://bsc-rpc.publicnode.com,https://bsc.drpc.org,https://1rpc.io/bnb'))
  .split(',').map(s => s.trim()).filter(Boolean);
export const CHAIN_ID = 56;
export const UNISWAP_QUOTER_ADDRESS = required('UNISWAP_QUOTER_ADDRESS');
export const BOT_PRIVATE_KEY = required('BOT_PRIVATE_KEY');
export const TAG_ATTRIBUTION = optional('TAG_ATTRIBUTION', '');

// --------------------------------------------------
// Database
// --------------------------------------------------
export const DATABASE_URL = required('DATABASE_URL');

// --------------------------------------------------
// Redis
// --------------------------------------------------
export const REDIS_URL = required('REDIS_URL');

// --------------------------------------------------
// Price Engine
// --------------------------------------------------
export const PRICE_POLL_INTERVAL_MS = Number(optional('PRICE_POLL_INTERVAL_MS', '30000'));

// --------------------------------------------------
// Evaluator
// --------------------------------------------------
export const EVALUATOR_CONCURRENCY = Number(optional('EVALUATOR_CONCURRENCY', '5'));
export const MAX_ASSETS_PER_WALLET = 100;

// --------------------------------------------------
// Executor
// --------------------------------------------------
export const EXECUTOR_CONCURRENCY = Number(optional('EXECUTOR_CONCURRENCY', '2'));
export const TX_TIMEOUT_MS = Number(optional('TX_TIMEOUT_MS', '120000'));
// BSC mempool: TXs at 0.02–1 gwei are stuck for hours (validators never mine
// them). Floor gas price + automatic bump on retry so TXs confirm.
export const MIN_GAS_PRICE_GWEI = Number(optional('MIN_GAS_PRICE_GWEI', '0.1'));
// Floor bajo: BSC base fee real ~0.05 gwei; 1.5 pagaba 50x de más.
// Los retries usan GAS_BUMP_FACTOR para reemplazar TXs pegadas same-nonce.
export const GAS_BUMP_FACTOR = Number(optional('GAS_BUMP_FACTOR', '2'));
// Gas del TX de invest. Medición real contra contrato 0x0e6B...f7f7
// (5 assets, paths vacíos): eth_estimateGas = 3,316,088. TX vieja exitosa
// gastó 3.78M con 6 assets → 4M con margen. Cabe en cualquier RPC público
// (< cap 16.77M), no requiere RPC sin cap.
// FIX 2026-12-10: el default anterior era 40_000_000 — las TXs quedaban stuck
// en mempool (nodos BSC descartan gas limits irrealmente altos a gasPrice de
// piso y nunca minan). El executor ahora firma con gas dinámico
// (measuredGas * 1.3); este valor queda solo como fallback/techo del gas límite.
export const INV_TX_GAS = BigInt(optional("INV_TX_GAS", "6000000"));
// Margen sobre gas medido para el gas limit firmado (x1.3).
export const MEASURED_GAS_MARGIN_NUM = 13n;
export const MEASURED_GAS_MARGIN_DEN = 10n;
export const PAUSE_SECONDS = 24 * 60 * 60; // 24h pause after sale

// --------------------------------------------------
// Queues (BullMQ names)
// --------------------------------------------------
export const QUEUE_NAMES = {
  EVALUATION: 'evaluation-queue',
  EXECUTION: 'execution-queue',
};

// --------------------------------------------------
// Constants
// --------------------------------------------------
export const BPS = 10_000n;
export const FEE_TIERS_V3 = [100, 500, 3000, 10000];
export const DEDUP_TTL_SECONDS = 300; // 5 min
export const LOCK_TTL_SECONDS = 120;  // 2 min
export const SNAPSHOT_TTL_SECONDS = 30; // 30s cache in Redis

// --------------------------------------------------
// Invest thresholds
// --------------------------------------------------
// Minimum base token (USDT) balance required to execute an invest.
// Below this, gas costs exceed the value being invested.
// 0.1 USDT = 100000000000000000 (18 decimals)
// Env var must be in wei (integer string). Default: 0.1 USDT
const _rawMinInvest = optional('MIN_INVEST_AMOUNT', '100000000000000000');
export const MIN_INVEST_AMOUNT = /^[0-9]+$/.test(_rawMinInvest)
  ? BigInt(_rawMinInvest)
  : BigInt('100000000000000000'); // fallback to 0.1 USDT

// Validation
if (!/^0x[0-9a-fA-F]{64}$/.test(BOT_PRIVATE_KEY)) {
  throw new Error('BOT_PRIVATE_KEY missing or invalid (must be 0x + 64 hex chars).');
}

if (PRICE_POLL_INTERVAL_MS < 5000) {
  console.warn('[config] PRICE_POLL_INTERVAL_MS < 5000 may cause RPC rate limits.');
}
