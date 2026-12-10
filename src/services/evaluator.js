/**
 * evaluator.js — Servicio que evalúa posiciones de múltiples wallets.
 * BNB Chain (BSC) — Chain ID 56.
 *
 * Uso: npm run evaluator
 */

import { createPublicClient, http, getAddress, formatUnits } from 'viem';
import { bsc } from 'viem/chains';
import { Worker, Queue } from 'bullmq';

import {
  BSC_RPC_URL,
  UNISWAP_QUOTER_ADDRESS,
  EVALUATOR_CONCURRENCY,
  MAX_ASSETS_PER_WALLET,
  BPS,
  FEE_TIERS_V3,
  QUEUE_NAMES,
  CHAIN_ID,
  DEDUP_TTL_SECONDS,
  DRY_RUN,
} from '../config.js';

import {
  stockWalletAbi,
  erc20Abi,
  quoterV2Abi,
} from '../lib/abi.js';

import {
  initDB,
  getActiveWallets,
  getRuntimeState,
  updateRuntimeState,
  updateAssetStatus,
  logActivity,
} from '../lib/db.js';

import { redis, getSnapshot, setDedup, clearDedup , getCooldown, setCooldown } from '../lib/redis.js';

// --------------------------------------------------
// Public client — BSC
// --------------------------------------------------

const publicClient = createPublicClient({
  chain: bsc,
  transport: http(BSC_RPC_URL),
});

// --------------------------------------------------
// Execution queue
// --------------------------------------------------

// Dedicated connection for the producer Queue — never share the Worker's
// ioredis connection with a Queue (causes silent add() hangs).
const queueConnection = redis.duplicate();
queueConnection.on('error', (err) => {
  console.error('[evaluator] Queue connection error:', err.message);
});

const executionQueue = new Queue(QUEUE_NAMES.EXECUTION, {
  connection: queueConnection,
});

executionQueue.on('error', (err) => {
  console.error('[evaluator] Execution queue error:', err.message);
});

// --------------------------------------------------
// Contract read helper
// --------------------------------------------------

async function readContract(contractAddress, functionName, args = []) {
  return publicClient.readContract({
    address: contractAddress,
    abi: stockWalletAbi,
    functionName,
    args,
  });
}

// --------------------------------------------------
// Get registered assets for a specific contract
// --------------------------------------------------

async function getRegisteredAssets(contractAddress) {
  const assets = [];

  for (let i = 0; i < MAX_ASSETS_PER_WALLET; i++) {
    try {
      const token = await readContract(contractAddress, 'assets', [BigInt(i)]);

      if (
        token &&
        token.toLowerCase() !== '0x0000000000000000000000000000000000000000'
      ) {
        assets.push(getAddress(token));
      }
    } catch (error) {
      const message = String(error?.shortMessage ?? error?.message ?? '');

      if (/network|timeout|rate|429|server error/i.test(message)) {
        throw error;
      }
      break;
    }
  }

  return [...new Set(assets)];
}

// --------------------------------------------------
// Evaluate a single token position
// --------------------------------------------------

async function evaluateTokenPosition(wallet, token, priceSnapshot) {
  const contractAddress = wallet.contract_address;

  const [balance, position, config, symbol, decimals] = await Promise.all([
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [contractAddress],
    }),
    readContract(contractAddress, 'assetPosition', [token]),
    readContract(contractAddress, 'assetConfig', [token]),
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'symbol',
    }).catch(() => 'UNKNOWN'),
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'decimals',
    }),
  ]);

  const invested = BigInt(position[1]);
  const stopLossBps = BigInt(config[1]);
  const takeProfitBps = BigInt(config[2]);

  if (balance === 0n || invested === 0n) {
    return { action: 'SKIP', reason: 'No balance or no investment' };
  }

  // Calculate current value from snapshot.
  // pricePerUnit is USDT per 1 real token (normalized by token decimals).
  const tokenDecimals = await publicClient.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'decimals',
  });
  const pricePerUnit = BigInt(priceSnapshot.pricePerUnit);
  const currentValue = (balance * pricePerUnit) / (10n ** BigInt(tokenDecimals));

  // Check triggers
  const belowStop =
    stopLossBps > 0n &&
    currentValue * BPS <= invested * stopLossBps;

  const aboveTake =
    takeProfitBps > 0n &&
    currentValue * BPS >= invested * takeProfitBps;

  let action = 'HOLD';
  let triggerType = null;
  let reason = 'Within thresholds';

  if (belowStop) {
    action = 'SELL_ALL';
    triggerType = 'stop_loss';
    reason = 'Stop loss triggered';
  } else if (aboveTake) {
    action = 'SELL_PROFIT';
    triggerType = 'take_profit';
    reason = 'Take profit triggered';
  }

  await updateAssetStatus({
    walletId: wallet.id,
    asset: token,
    symbol,
    balance: formatUnits(balance, decimals),
    estimatedValue: formatUnits(currentValue, 18),
    invested: formatUnits(invested, 18),
    poolFee: priceSnapshot.fee,
    action: action === 'HOLD' ? 'HOLD' : action,
    reason,
  });

  if (action === 'HOLD') {
    return { action: 'HOLD', reason };
  }

  // ---- CONFIRMACIÓN con quote real (unificación con el executor) ----
  // El snapshot es lineal (precio por unidad, sin slippage) y dispara en la
  // frontera; el executor revalida con QuoterV2 sobre el balance real.
  // Re-cotizamos YA con el mismo método: solo encolamos si el número real
  // confirma el trigger. Termina el loop trigger->cancel->retrigger.
  const usdcToken = getAddress(await readContract(contractAddress, 'usdc'));
  let freshBest = null;
  let quoteErrors = [];
  for (const fee of FEE_TIERS_V3) {
    try {
      const r = await publicClient.readContract({
        address: UNISWAP_QUOTER_ADDRESS,
        abi: quoterV2Abi,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn: getAddress(token),
          tokenOut: usdcToken,
          amountIn: balance,
          fee,
          sqrtPriceLimitX96: 0n,
        }],
      });
      const out = r[0];
      if (out != null && (!freshBest || out > freshBest.amountOut)) {
        freshBest = { fee, amountOut: out };
      }
    } catch (err) {
      const msg = String(err?.shortMessage ?? err?.message ?? '');
      if (msg) quoteErrors.push(`${fee}: ${msg.slice(0, 60)}`);
    }
  }

  let realValue = currentValue;
  if (freshBest && freshBest.amountOut > 0n) {
    realValue = freshBest.amountOut;
  } else {
    // Sin quote real disponible → el executor no podrá ejecutar tampoco:
    // registrar y NO encolar (evita trigger->FAILED garantizado).
    await updateAssetStatus({
      walletId: wallet.id,
      asset: token,
      symbol,
      balance: formatUnits(balance, decimals),
      estimatedValue: formatUnits(currentValue, 18),
      invested: formatUnits(invested, 18),
      poolFee: priceSnapshot.fee,
      action: 'HOLD',
      reason: 'Trigger por snapshot pero sin quote real (pool sin liquidez) — no se encola',
    });
    return { action: 'SKIP', reason: 'no_real_quote' };
  }

  const realBelowStop = stopLossBps > 0n && realValue * BPS <= invested * stopLossBps;
  const realAboveTake = takeProfitBps > 0n && realValue * BPS >= invested * takeProfitBps;

  if (triggerType === 'stop_loss' && !realBelowStop) {
    await updateAssetStatus({
      walletId: wallet.id,
      asset: token,
      symbol,
      balance: formatUnits(balance, decimals),
      estimatedValue: formatUnits(realValue, 18),
      invested: formatUnits(invested, 18),
      poolFee: freshBest.fee,
      action: 'HOLD',
      reason: `Snapshot disparó SL pero valor real (${formatUnits(realValue, 18)}) esta sobre umbral — no se encola`,
    });
    return { action: 'HOLD', reason: 'real_quote_above_stop' };
  }
  if (triggerType === 'take_profit' && !realAboveTake) {
    await updateAssetStatus({
      walletId: wallet.id,
      asset: token,
      symbol,
      balance: formatUnits(balance, decimals),
      estimatedValue: formatUnits(realValue, 18),
      invested: formatUnits(invested, 18),
      poolFee: freshBest.fee,
      action: 'HOLD',
      reason: `Snapshot disparó TP pero valor real (${formatUnits(realValue, 18)}) esta bajo umbral — no se encola`,
    });
    return { action: 'HOLD', reason: 'real_quote_below_take' };
  }

  if (action === 'HOLD') {
    return { action: 'HOLD', reason };
  }

  const dedupKey = `sell:${CHAIN_ID}:${contractAddress.toLowerCase()}:${token.toLowerCase()}`;
  const isUnique = await setDedup(dedupKey, DEDUP_TTL_SECONDS);

  if (!isUnique) {
    console.log(`[evaluator] Dedup hit — skipping ${token.slice(0, 8)}... on ${contractAddress.slice(0, 8)}...`);
    return { action: 'DEDUPED', reason: 'Duplicate trigger' };
  }

  // Read V4 sell pools and asset path for executor
  // NOTE: serialize BigInt to string — BullMQ job payloads must be JSON-safe.
  let v4SellPools = [];
  try {
    // v4SellPoolsByToken es un mapping(address => V4PoolData[]) — se lee índice
    // por índice hasta que revierte (no existe getter tipo array del mapping).
    let idx = 0;
    for (;;) {
      try {
        const p = await readContract(contractAddress, 'v4SellPoolsByToken', [token, BigInt(idx)]);
        v4SellPools.push({
          tokenIn: p[0],
          tokenOut: p[1],
          fee: p[2].toString(),
          tickSpacing: p[3].toString(),
          hooks: p[4],
        });
        idx++;
      } catch (readErr) {
        const msg = String(readErr?.shortMessage ?? readErr?.message ?? '');
        if (/network|timeout|rate|429|server error/i.test(msg)) throw readErr;
        break; // índice fuera de rango — fin del array
      }
    }
    v4SellPools = JSON.parse(JSON.stringify(v4SellPools, (_, v) =>
      typeof v === 'bigint' ? v.toString() : v
    ));
  } catch {
    // V4 may not be configured
  }

  let assetPath = '0x';
  try {
    assetPath = await readContract(contractAddress, 'assetPath', [token]);
  } catch {
    // default empty path
  }

  const jobPayload = {
    walletId: wallet.id,
    contractAddress,
    chainId: CHAIN_ID,
    tokenAddress: token,
    triggerType,
    assetPath,
    v4SellPools: v4SellPools || [],
    priceSnapshotId: priceSnapshot.timestamp,
    detectedAt: Date.now(),
  };

  try {
    // Defensive: fail fast with a clear error if payload is not JSON-safe
    JSON.stringify(jobPayload);

    await executionQueue.add('execute-sale', jobPayload, {
      // jobId must be unique per attempt and BullMQ forbids ":" in custom ids.
      // Use dash-joined sanitized parts instead of the raw dedup key.
      jobId: `exe-sale-${wallet.id}-${triggerType}-${Date.now()}`,
      removeOnComplete: 100,
      removeOnFail: 50,
    });
  } catch (addError) {
    const errMsg = addError?.stack || addError?.message || String(addError);
    // Release dedup so the next cycle retries the enqueue cleanly
    await clearDedup(dedupKey);
    console.error(`[evaluator] ❌ Failed to enqueue execute-sale for ${token.slice(0, 8)}...:`, errMsg);
    // Persist the failure — visible without access to Railway logs
    try {
      await logActivity({
        walletId: wallet.id,
        type: 'sale',
        asset: token,
        assetSymbol: symbol,
        balance: formatUnits(balance, decimals),
        estimatedValue: formatUnits(currentValue, 18),
        invested: formatUnits(invested, 18),
        action: 'ENQUEUE_FAILED',
        reason: `Failed to enqueue execute-sale: ${errMsg.slice(0, 500)}`,
      });
    } catch { /* logging must never mask the original error */ }
    throw addError;
  }

  await logActivity({
    walletId: wallet.id,
    type: 'sale',
    asset: token,
    assetSymbol: symbol,
    balance: formatUnits(balance, decimals),
    estimatedValue: formatUnits(currentValue, 18),
    invested: formatUnits(invested, 18),
    action: DRY_RUN ? 'SIMULATE_SELL' : action,
    reason: `${reason} | currentValue: ${formatUnits(currentValue, 18)} | invested: ${formatUnits(invested, 18)} | SL: ${stopLossBps}bps | TP: ${takeProfitBps}bps`,
  });

  console.log(`[evaluator] ⚠ Trigger: ${triggerType} for ${symbol} (${token.slice(0, 8)}...) on wallet ${wallet.id}`);

  return { action, triggerType, reason };
}

// --------------------------------------------------
// Process a market evaluation job
// --------------------------------------------------

async function processEvaluationJob(job) {
  const { marketId, tokenIn, tokenOut, pricePerUnit, fee, source, blockNumber, timestamp } = job.data;

  console.log(`[evaluator] Market ${marketId}: ${tokenIn.slice(0, 8)}... -> ${tokenOut.slice(0, 8)}...`);

  const priceSnapshot = {
    tokenIn, tokenOut, pricePerUnit, fee, source, blockNumber, timestamp,
  };

  const wallets = await getActiveWallets();

  if (wallets.length === 0) {
    console.warn('[evaluator] No active wallets');
    return;
  }

  console.log(`[evaluator] Evaluating ${wallets.length} wallets`);

  let triggers = 0;
  let errors = 0;

  for (const wallet of wallets) {
    // Skip if wrong chain
    if (Number(wallet.chain_id) !== CHAIN_ID) continue;

    // NOTE: runtimeState.pause_until only gates RE-INVEST (handled by executor
    // + event-sync). SL/TP evaluation and sale detection must ALWAYS run — a
    // paused wallet must keep being monitored.

    // Check contract pause/tradingPause
    try {
      const [paused, tradingPaused] = await Promise.all([
        readContract(wallet.contract_address, 'paused'),
        readContract(wallet.contract_address, 'tradingPaused'),
      ]);
      if (paused || tradingPaused) continue;
    } catch {
      console.warn(`[evaluator] Can't read pause state for wallet ${wallet.id}`);
      errors++;
      continue;
    }

    // Get assets
    let assets;
    try {
      assets = await getRegisteredAssets(wallet.contract_address);
    } catch (err) {
      console.error(`[evaluator] Failed to get assets for wallet ${wallet.id}:`, err.message);
      errors++;
      continue;
    }

    // Filter assets matching this market's tokenIn
    const relevantAssets = assets.filter(
      (a) => a.toLowerCase() === tokenIn.toLowerCase()
    );

    if (relevantAssets.length === 0) continue;

    for (const token of relevantAssets) {
      try {
        const result = await evaluateTokenPosition(wallet, token, priceSnapshot);
        if (result.action === 'SELL_ALL' || result.action === 'SELL_PROFIT') {
          triggers++;
        }
        await updateRuntimeState(wallet.id, {
          last_evaluated_at: Date.now(),
        });
      } catch (err) {
        console.error(`[evaluator] Error evaluating ${token.slice(0, 8)}... on wallet ${wallet.id}:`, err.message);
        errors++;
      }
    }
  }

  console.log(`[evaluator] Market ${marketId} done: ${triggers} triggers, ${errors} errors`);
}

// --------------------------------------------------
// Health check
// --------------------------------------------------

import { createServer } from 'http';

const healthServer = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'evaluator', timestamp: Date.now() }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

const HEALTH_PORT = Number(process.env.HEALTH_PORT || '3002');

// --------------------------------------------------
// Startup
// --------------------------------------------------

async function main() {
  console.log('[evaluator] Starting...');
  console.log(`[evaluator] RPC: ${BSC_RPC_URL}`);
  console.log(`[evaluator] Chain: BNB Chain (BSC, chainId: ${CHAIN_ID})`);
  console.log(`[evaluator] Concurrency: ${EVALUATOR_CONCURRENCY}`);
  console.log(`[evaluator] DRY_RUN: ${DRY_RUN}`);

  await initDB();

  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) {
    throw new Error(`Chain ID ${chainId}; expected BSC ${CHAIN_ID}`);
  }
  console.log(`[evaluator] Connected to BNB Chain (chainId: ${chainId})`);

  healthServer.listen(HEALTH_PORT, () => {
    console.log(`[evaluator] Health check on :${HEALTH_PORT}/health`);
  });

  const worker = new Worker(
    QUEUE_NAMES.EVALUATION,
    async (job) => {
      console.log(`[evaluator] Job ${job.id}: ${job.name}`);
      await processEvaluationJob(job);
    },
    {
      connection: redis,
      concurrency: EVALUATOR_CONCURRENCY,
    }
  );

  worker.on('completed', (job) => {
    console.log(`[evaluator] Job ${job.id} completed`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[evaluator] Job ${job?.id} failed:`, err.message);
  });

  worker.on('error', (err) => {
    console.error('[evaluator] Worker error:', err.message);
  });

  console.log('[evaluator] Worker started, waiting for jobs...');

  const shutdown = async () => {
    console.log('[evaluator] Shutting down...');
    await worker.close();
    await executionQueue.close();
    await queueConnection.quit();
    healthServer.close();
    await redis.quit();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[evaluator] Fatal:', err);
  process.exit(1);
});
