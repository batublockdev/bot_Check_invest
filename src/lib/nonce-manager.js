/**
 * nonce-manager.js — Atomic nonce coordination via Redis.
 * Keyed by chainId:signerAddress to avoid collisions.
 *
 * Strategy:
 * 1. On first use, sync from on-chain transactionCount.
 * 2. Use Redis INCR for atomic increment.
 * 3. Periodic resync to correct drift (e.g. after txs from other sources).
 */

import { redis } from './redis.js';

const NONCE_PREFIX = 'nonce';
const RESYNC_INTERVAL_MS = 60_000; // resync every 60s

// Allow redis to run slightly ahead of the chain (pending txs in flight).
// Beyond this margin the counter is considered drifted and gets reset.
const DRIFT_TOLERANCE = 5;

const resyncTimestamps = new Map();

/**
 * Build Redis key for nonce tracking.
 */
function nonceKey(chainId, signerAddress) {
  return `${NONCE_PREFIX}:${chainId}:${signerAddress.toLowerCase()}`;
}

/**
 * Get the next nonce for a signer on a given chain.
 * Uses Redis INCR for atomic increment.
 * Syncs from on-chain on first use or periodically.
 *
 * @param {object} publicClient - viem public client
 * @param {number} chainId
 * @param {string} signerAddress
 * @returns {Promise<number>}
 */
export async function getNextNonce(publicClient, chainId, signerAddress) {
  const key = nonceKey(chainId, signerAddress);

  // FIX 2026-12-10: resync SIEMPRE contra el nonce PENDING (incluye TXs en
  // mempool). Con tag 'latest' + throttle de 60s, tras TXs stuck/descartadas
  // el manager devolvía nonces ya gastados → "nonce too low" en cadena.
  // Una lectura extra por TX es barata vs el costo de nonces inválidos.
  const onChainNonce = await publicClient.getTransactionCount({
    address: signerAddress,
    blockTag: 'pending',
  }).catch(() => publicClient.getTransactionCount({ address: signerAddress }));

  const exists = await redis.exists(key);
  const currentRedis = exists ? parseInt(await redis.get(key), 10) : onChainNonce;

  if (onChainNonce !== currentRedis) {
    // pending es la verdad: cubre TXs minadas Y TXs en mempool.
    if (currentRedis < onChainNonce) {
      console.log(`[nonce] Resynced ${key} ${currentRedis} -> pending on-chain: ${onChainNonce}`);
    } else {
      console.error(
        `[nonce] DRIFT DETECTED ${key}: redis=${currentRedis} >> pending=${onChainNonce}. ` +
        `Counter reset to pending value. TXs con nonces >= ${onChainNonce} enviadas por este bot nunca minarán.`
      );
    }
    await redis.set(key, onChainNonce);
    resyncTimestamps.set(key, Date.now());
  } else {
    resyncTimestamps.set(key, resyncTimestamps.get(key) && Date.now() - (resyncTimestamps.get(key) || 0) < RESYNC_INTERVAL_MS
      ? resyncTimestamps.get(key) : Date.now());
  }

  // Atomic increment
  const nonce = await redis.incr(key);

  return nonce - 1; // INCR returns value after increment; we want the nonce to use
}

/**
 * Rollback nonce by 1 (e.g. if a tx failed before being sent).
 */
export async function rollbackNonce(chainId, signerAddress) {
  const key = nonceKey(chainId, signerAddress);
  await redis.decr(key);
  console.log(`[nonce] Rolled back ${key}`);
}

/**
 * Force resync on next call.
 */
export function forceResync(chainId, signerAddress) {
  const key = nonceKey(chainId, signerAddress);
  resyncTimestamps.set(key, 0);
}
