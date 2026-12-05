/**
 * executor.js — Servicio que ejecuta ventas e inversiones on-chain.
 * BNB Chain (BSC) — Chain ID 56.
 *
 * Uso: npm run executor
 */

import {
  createPublicClient,
  createWalletClient,
  http,
  getAddress,
  formatUnits,
  keccak256,
  encodeFunctionData,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bsc } from 'viem/chains';
import { Worker } from 'bullmq';

import {
  BSC_RPC_URL,
  BSC_RPC_FALLBACKS,
  UNISWAP_QUOTER_ADDRESS,
  BOT_PRIVATE_KEY,
  TAG_ATTRIBUTION,
  EXECUTOR_CONCURRENCY,
  TX_TIMEOUT_MS,
  MIN_GAS_PRICE_GWEI,
  GAS_BUMP_FACTOR,
  PAUSE_SECONDS,
  BPS,
  FEE_TIERS_V3,
  QUEUE_NAMES,
  CHAIN_ID,
  LOCK_TTL_SECONDS,
  DEDUP_TTL_SECONDS,
  DRY_RUN,
  MIN_INVEST_AMOUNT,
  INV_TX_GAS,
} from '../config.js';

import {
  stockWalletAbi,
  erc20Abi,
  quoterV2Abi,
  wbnbAbi,
} from '../lib/abi.js';

// --------------------------------------------------
// WBNB — BNB Chain
// --------------------------------------------------
const WBNB_ADDRESS = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';

// Gas management thresholds (in wei)
const MIN_BNB_THRESHOLD = 100000n * 10n ** 15n;      // 0.0001 BNB — mínimo para operar
const TARGET_BNB_BUFFER = 500000n * 10n ** 15n;       // 0.0005 BNB — buffer cómodo (10-20 TXs)
const UNWRAP_COST_BNB = 21000n * 10n ** 9n;           // ~0.000021 BNB @ 1 gwei — costo del unwrap
const UNWRAP_MAX_RATIO = 5n;                          // unwrap solo si costo < 5% del amount

import {
  initDB,
  getRuntimeState,
  updateRuntimeState,
  createExecutionRecord,
  updateExecutionRecord,
  logActivity,
  updateAssetStatus,
} from '../lib/db.js';

import { redis, acquireLock, releaseLock, clearDedup, setCooldown } from '../lib/redis.js';

// Cooldown after a trigger is cancelled by revalidation (prevents the
// SELL_ALL -> CANCELLED -> SELL_ALL oscillation loop at threshold boundary).
const TRIGGER_COOLDOWN_SECONDS = 15 * 60; // 15 min
import { getNextNonce, rollbackNonce, forceResync } from '../lib/nonce-manager.js';

// --------------------------------------------------
// Clients — BSC
// --------------------------------------------------

const account = privateKeyToAccount(BOT_PRIVATE_KEY);

// Transport con RPC fallback: rota al siguiente endpoint cuando el primario
// retorna error HTTP o una respuesta RPC de error (ej. gas limit too high).
const rpcChain = [BSC_RPC_URL, ...BSC_RPC_FALLBACKS].filter(
  (url, i, arr) => arr.indexOf(url) === i
);
let _rpcIndex = 0;

function makeTransport() {
  return http(rpcChain[_rpcIndex], { retryCount: 2, timeout: 20_000 });
}

const publicClient = createPublicClient({
  chain: bsc,
  transport: makeTransport(),
});

// No attribution tags on BSC (Celo-specific)
const walletClient = createWalletClient({
  account,
  chain: bsc,
  transport: makeTransport(),
});

/**
 * Detecta el clásico error "transaction gas limit too high (cap: 16777216)"
 * del RPC público (bsc-dataseed y similares) y rota al siguiente RPC.
 * @returns {boolean} true si rotó (re-intentar TX)
 */
function rotateRpcOnGasCap(err) {
  const msg = String(err?.message ?? err?.shortMessage ?? err?.details ?? '').toLowerCase();
  const isGasCap =
    msg.includes('gas limit too high') ||
    msg.includes('cap: 16777216') ||
    (msg.includes('gas') && msg.includes('16777216'));
  if (!isGasCap) return false;
  if (_rpcIndex >= rpcChain.length - 1) return false; // sin más fallbacks
  _rpcIndex += 1;
  console.warn(`[executor] RPC cap de gas detectado — rotando a: ${rpcChain[_rpcIndex]}`);
  // Recrear clients con el nuevo endpoint
  const t = makeTransport();
  Object.assign(publicClient, createPublicClient({ chain: bsc, transport: t }));
  Object.assign(walletClient, createWalletClient({ account, chain: bsc, transport: t }));
  return true;
}

/**
 * Gas price floor + retry bump. BSC mempool: TXs at 0.02–1 gwei get stuck
 * for hours and block the whole nonce queue. Every send uses at least
 * MIN_GAS_PRICE_GWEI; retries multiply by GAS_BUMP_FACTOR so a stuck TX
 * can be replaced same-nonce.
 */
let _gasBumpMultiplier = 1;
function resetGasBump() { _gasBumpMultiplier = 1; }
function nextGasBump() { _gasBumpMultiplier *= GAS_BUMP_FACTOR; return _gasBumpMultiplier; }
// Tope de gasPrice para TXs normales — evita sobre-pago en picos transitorios
// de baseFee (lección invest 0xfef2b5ee: firmada a 2 gwei con baseFee baja,
// quedó pegada y su reemplazo costó 35x más de lo necesario).
const MAX_GAS_PRICE_GWEI = Number(process.env.MAX_GAS_PRICE_GWEI ?? '1.0');
async function getMinGasPrice() {
  let gwei = MIN_GAS_PRICE_GWEI;
  try {
    const block = await publicClient.getBlock({ blockTag: 'latest' });
    const base = block.baseFeePerGas ? Number(block.baseFeePerGas) / 1e9 : 0;
    // Margen 20% sobre baseFee (antes base*2+0.5 pagaba ~40x de más).
    gwei = Math.min(MAX_GAS_PRICE_GWEI, Math.max(MIN_GAS_PRICE_GWEI, base * 1.2));
  } catch { /* fallback to floor */ }
  return BigInt(Math.round(gwei * 1e9 * _gasBumpMultiplier));
}

// --------------------------------------------------
// Gas management — WBNB unwrap inteligente
// --------------------------------------------------

/**
 * ensureGasBalance()
 *
 * Verifica el balance de BNB nativo del bot. Si es insuficiente para operar,
 * hace unwrap de WBNB → BNB.
 *
 * Estrategia:
 * - Si BNB >= MIN_BNB_THRESHOLD → no hace nada (tiene suficiente)
 * - Si BNB < MIN_BNB_THRESHOLD y hay WBNB disponible:
 *   - Calcula cuánto BNB necesita para llegar al TARGET_BNB_BUFFER
 *   - Verifica que el costo del unwrap (< 5% del amount a unwrap)
 *   - Si la relación es buena → unwrap
 *   - Si la relación es mala (poco WBNB) → log warning, no unwrap
 *
 * @returns {Object} { bnbBalance, wbnbBalance, unwrapped, skipped }
 */
async function ensureGasBalance() {
  // 1. Verificar balance BNB nativo
  const bnbBalance = await publicClient.getBalance({ address: account.address });

  // 2. Si tiene suficiente BNB → no hacer nada
  if (bnbBalance >= MIN_BNB_THRESHOLD) {
    return { bnbBalance, wbnbBalance: 0n, unwrapped: false, skipped: 'sufficient_bnb' };
  }

  // 3. Verificar balance WBNB
  const wbnbBalance = await publicClient.readContract({
    address: WBNB_ADDRESS,
    abi: wbnbAbi,
    functionName: 'balanceOf',
    args: [account.address],
  });

  if (wbnbBalance === 0n) {
    console.warn(`[executor] ⚠️ BNB bajo (${formatUnits(bnbBalance, 18)} BNB) y sin WBNB para unwrap`);
    return { bnbBalance, wbnbBalance: 0n, unwrapped: false, skipped: 'no_wbnb' };
  }

  // 4. Calcular cuánto unwrap
  const bnbNeeded = TARGET_BNB_BUFFER - bnbBalance;
  const amountToUnwrap = wbnbBalance >= bnbNeeded ? bnbNeeded : wbnbBalance;

  // 5. Verificar relación costo/beneficio
  //    costo unwrap = UNWRAP_COST_BNB
  //    beneficio = amountToUnwrap
  //    Si costo > 5% del amount → no vale la pena

  if (amountToUnwrap <= UNWRAP_COST_BNB) {
    console.warn(
      `[executor] ⚠️ WBNB muy poco (${formatUnits(wbnbBalance, 18)} BNB) — ` +
      `unwrap costaría más de lo que recibiría. Acumulando...`
    );
    return { bnbBalance, wbnbBalance, unwrapped: false, skipped: 'insufficient_wbnb' };
  }

  const costRatio = (UNWRAP_COST_BNB * 100n) / amountToUnwrap;
  if (costRatio > UNWRAP_MAX_RATIO) {
    console.warn(
      `[executor] ⚠️ Unwrap no rentable: costo ${formatUnits(UNWRAP_COST_BNB, 18)} BNB ` +
      `vs ${formatUnits(amountToUnwrap, 18)} BNB (${costRatio}%). Acumulando WBNB...`
    );
    return { bnbBalance, wbnbBalance, unwrapped: false, skipped: 'not_profitable' };
  }

  // 6. Ejecutar unwrap: WBNB.withdraw(amount)
  console.log(
    `[executor] Unwrapping ${formatUnits(amountToUnwrap, 18)} WBNB → BNB ` +
    `(bnb: ${formatUnits(bnbBalance, 18)}, wbnb: ${formatUnits(wbnbBalance, 18)})`
  );

  const nonce = await getNextNonce(publicClient, CHAIN_ID, account.address);

  try {
    const txHash = await walletClient.writeContract({
      address: WBNB_ADDRESS,
      abi: wbnbAbi,
      functionName: 'withdraw',
      args: [amountToUnwrap],
      nonce,
      gasPrice: await getMinGasPrice(),
    });

    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: TX_TIMEOUT_MS,
    });

    if (receipt.status !== 'success') {
      console.error(`[executor] Unwrap TX reverted: ${txHash}`);
      await rollbackNonce(CHAIN_ID, account.address);
      return { bnbBalance, wbnbBalance, unwrapped: false, skipped: 'tx_reverted' };
    }

    const newBnbBalance = await publicClient.getBalance({ address: account.address });
    console.log(
      `[executor] ✓ Unwrap confirmado: BNB ${formatUnits(bnbBalance, 18)} → ${formatUnits(newBnbBalance, 18)}`
    );

    return { bnbBalance: newBnbBalance, wbnbBalance, unwrapped: true, txHash };
  } catch (err) {
    console.error(`[executor] Unwrap failed:`, err.shortMessage ?? err.message);
    await rollbackNonce(CHAIN_ID, account.address);
    return { bnbBalance, wbnbBalance, unwrapped: false, skipped: 'unwrap_failed' };
  }
}

// --------------------------------------------------
// Broadcast fan-out — difunde raw TX a todos los RPCs
// --------------------------------------------------

/**
 * Firma localmente y difunde la TX a todos los RPCs del pool.
 * Problema previo: un solo nodo RPC devuelve hash válido pero descarta
 * la TX silenciosamente (min-gas-price interno) → nunca mina y nadie la ve.
 * El fan-out garantiza que al menos un nodo en la red la tenga.
 * @returns {Promise<string>} hash de la TX
 */
async function broadcastTxWithFanout(txParams) {
  const serialized = await account.signTransaction({
    ...txParams,
    chainId: CHAIN_ID,
    type: 'legacy',
  });
  const txHash = keccak256(serialized);

  const results = await Promise.allSettled(
    rpcChain.map(async (url) => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1,
          method: 'eth_sendRawTransaction',
          params: [serialized],
        }),
        signal: AbortSignal.timeout(15_000),
      }).then((r) => r.json());
      if (res.error) throw new Error(String(res.error.message ?? 'rpc error').slice(0, 100));
      return res.result;
    })
  );

  const ok = results.filter((r) => r.status === 'fulfilled');
  const failed = results.filter((r) => r.status === 'rejected');
  if (ok.length === 0) {
    const firstErr = failed[0]?.reason?.message ?? 'unknown';
    throw new Error(`Broadcast falló en todos los RPCs: ${firstErr}`);
  }
  const hashes = new Set(ok.map((r) => r.value));
  if (hashes.size > 1) {
    console.warn(`[executor] ⚠️ RPCs retornaron hashes distintos: ${[...hashes].join(', ')}`);
  }
  console.log(`[executor] Broadcast OK en ${ok.length}/${rpcChain.length} RPCs: ${txHash}`);
  return txHash;
}

/**
 * Verifica que la TX exista en algún RPC (propagación real entre nodos).
 */
async function verifyPropagation(txHash) {
  for (const url of rpcChain) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getTransactionByHash', params: [txHash] }),
        signal: AbortSignal.timeout(10_000),
      }).then((r) => r.json());
      if (res.result) return true;
    } catch { /* next */ }
  }
  return false;
}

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
// V3 quoting (for revalidation)
// --------------------------------------------------

async function quoteBestV3(tokenIn, tokenOut, amountIn) {
  let best = null;

  for (const fee of FEE_TIERS_V3) {
    try {
      const result = await publicClient.readContract({
        address: UNISWAP_QUOTER_ADDRESS,
        abi: quoterV2Abi,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn: getAddress(tokenIn),
          tokenOut: getAddress(tokenOut),
          amountIn,
          fee,
          sqrtPriceLimitX96: 0n,
        }],
      });

      const amountOut = result[0];
      if (amountOut == null) continue;

      if (!best || amountOut > best.amountOut) {
        best = { fee, amountOut };
      }
    } catch {
      // Pool may not exist
    }
  }

  return best;
}

// --------------------------------------------------
// Check ADGENT_ROLE
// --------------------------------------------------

async function checkAgentRole(contractAddress) {
  const role = await readContract(contractAddress, 'ADGENT_ROLE');
  const authorized = await readContract(contractAddress, 'hasRole', [role, account.address]);

  if (!authorized) {
    throw new Error(
      `Account ${account.address} does not have ADGENT_ROLE on ${contractAddress}`
    );
  }

  return true;
}

// --------------------------------------------------
// Execute a sell job
// --------------------------------------------------

async function processSellJob(job) {
  const {
    walletId, contractAddress, chainId,
    tokenAddress, triggerType,
    assetPath, v4SellPools, detectedAt,
  } = job.data;

  const contract = getAddress(contractAddress);
  const token = getAddress(tokenAddress);
  const lockKey = `lock:${chainId}:${contract.toLowerCase()}:${token.toLowerCase()}`;

  console.log(`[executor] Sell: ${triggerType} for ${token.slice(0, 8)}... on ${contract.slice(0, 8)}...`);

  // Ensure bot has enough BNB for gas before executing
  await ensureGasBalance();

  const locked = await acquireLock(lockKey, LOCK_TTL_SECONDS);
  if (!locked) {
    console.log(`[executor] Lock held — skipping`);
    return { status: 'skipped', reason: 'lock_held' };
  }

  const execRecordId = await createExecutionRecord({
    walletId, tokenAddress: token, triggerType,
  });

  try {
    // Check pause states
    const [paused, tradingPaused] = await Promise.all([
      readContract(contract, 'paused'),
      readContract(contract, 'tradingPaused'),
    ]);

    if (paused || tradingPaused) {
      console.log(`[executor] Contract paused — skipping`);
      await updateExecutionRecord(execRecordId, { status: 'failed', error: 'Contract paused' });
      return { status: 'skipped', reason: 'contract_paused' };
    }

    // NOTE: runtimeState.pause_until only gates RE-INVEST (processInvestJob).
    // Stop-loss / take-profit sales must always execute, even right after a
    // previous sale triggered the reinvest pause.

    // Revalidate position
    const [balance, position, config, symbol, decimals] = await Promise.all([
      publicClient.readContract({
        address: token, abi: erc20Abi, functionName: 'balanceOf', args: [contract],
      }),
      readContract(contract, 'assetPosition', [token]),
      readContract(contract, 'assetConfig', [token]),
      publicClient.readContract({
        address: token, abi: erc20Abi, functionName: 'symbol',
      }).catch(() => 'UNKNOWN'),
      publicClient.readContract({
        address: token, abi: erc20Abi, functionName: 'decimals',
      }),
    ]);

    const invested = BigInt(position[1]);
    const stopLossBps = BigInt(config[1]);
    const takeProfitBps = BigInt(config[2]);

    if (balance === 0n || invested === 0n) {
      await updateExecutionRecord(execRecordId, { status: 'failed', error: 'No balance or investment' });
      return { status: 'skipped', reason: 'no_balance' };
    }

    // Fresh price quote
    const baseToken = getAddress(await readContract(contract, 'usdc'));
    const freshQuote = await quoteBestV3(token, baseToken, balance);

    if (!freshQuote) {
      await updateExecutionRecord(execRecordId, { status: 'failed', error: 'No quote available' });
      return { status: 'failed', reason: 'no_quote' };
    }

    const currentValue = freshQuote.amountOut;

    // Re-check triggers (with tolerance to avoid trigger/cancel oscillation
    // at the exact threshold boundary — revalidation quote differs from the
    // evaluator's price-engine quote by slippage/block timing).
    // REVAL_TOLERANCE_BPS: if the trigger fired but a fresh quote is within
    // this margin of the threshold, still execute (don't cancel).
    const REVAL_TOLERANCE_BPS = 50n; // 0.5%
    const belowStop =
      stopLossBps > 0n &&
      currentValue * BPS <= invested * stopLossBps + (invested * REVAL_TOLERANCE_BPS) / BPS;
    const aboveTake =
      takeProfitBps > 0n &&
      currentValue * BPS >= invested * takeProfitBps - (invested * REVAL_TOLERANCE_BPS) / BPS;

    if (triggerType === 'stop_loss' && !belowStop) {
      console.log(`[executor] Stop loss no longer valid — price recovered`);
      await updateExecutionRecord(execRecordId, { status: 'failed', error: 'Trigger expired' });
      // Cooldown so the evaluator stops re-triggering every cycle while the
      // price oscillates around the SL threshold.
      await setCooldown(`triggercooldown:${chainId}:${contract.toLowerCase()}:${token.toLowerCase()}`, TRIGGER_COOLDOWN_SECONDS);
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        action: 'CANCELLED', reason: `SL revalidation failed — price recovered`,
      });
      return { status: 'cancelled', reason: 'trigger_expired' };
    }

    if (triggerType === 'take_profit' && !aboveTake) {
      console.log(`[executor] Take profit no longer valid — price dropped`);
      await updateExecutionRecord(execRecordId, { status: 'failed', error: 'Trigger expired' });
      // Cooldown so the evaluator stops re-triggering every cycle while the
      // price oscillates around the TP threshold.
      await setCooldown(`triggercooldown:${chainId}:${contract.toLowerCase()}:${token.toLowerCase()}`, TRIGGER_COOLDOWN_SECONDS);
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        action: 'CANCELLED', reason: `TP revalidation failed — price dropped`,
      });
      return { status: 'cancelled', reason: 'trigger_expired' };
    }

    console.log(`[executor] Revalidation passed: ${triggerType} for ${symbol}`);
    console.log(`  Balance: ${formatUnits(balance, decimals)} ${symbol}`);
    console.log(`  Current value: ${formatUnits(currentValue, 18)}`);
    console.log(`  Invested: ${formatUnits(invested, 18)}`);

    // Check ADGENT_ROLE
    await checkAgentRole(contract);

    // DRY_RUN
    if (DRY_RUN) {
      console.log(`[executor] [DRY RUN] Would send selltoken(${token}, path, v4Pools)`);
      await updateExecutionRecord(execRecordId, { status: 'confirmed', error: 'DRY_RUN' });
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        balance: formatUnits(balance, decimals),
        estimatedValue: formatUnits(currentValue, 18),
        invested: formatUnits(invested, 18),
        action: triggerType === 'stop_loss' ? 'SIMULATE_SELL_ALL' : 'SIMULATE_SELL_PROFIT',
        reason: `DRY_RUN — ${triggerType} confirmed but not executed`,
        poolFee: freshQuote.fee,
      });
      return { status: 'simulated', reason: 'dry_run' };
    }

    // Get nonce
    const nonce = await getNextNonce(publicClient, chainId, account.address);
    console.log(`[executor] Using nonce: ${nonce}`);

    const sellPath = assetPath && assetPath !== '0x' ? assetPath : '0x';

    // Simulate
    let request;
    try {
      const simResult = await publicClient.simulateContract({
        address: contract,
        abi: stockWalletAbi,
        functionName: 'selltoken',
        args: [token, sellPath, v4SellPools || []],
        account,
      });
      request = simResult.request;
    } catch (simError) {
      console.error(`[executor] Simulation failed:`, simError.shortMessage ?? simError.message);
      await rollbackNonce(chainId, account.address);
      await updateExecutionRecord(execRecordId, {
        status: 'failed',
        error: `Simulation failed: ${simError.shortMessage ?? simError.message}`,
      });
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        action: 'FAILED', reason: `Simulation reverted: ${simError.shortMessage ?? simError.message}`,
      });
      return { status: 'failed', reason: 'simulation_reverted' };
    }

    // Send
    let txHash;
    try {
      txHash = await walletClient.writeContract({
        ...request, nonce, gasPrice: await getMinGasPrice(),
      });
    } catch (sendError) {
      console.error(`[executor] Send failed:`, sendError.shortMessage ?? sendError.message);
      await rollbackNonce(chainId, account.address);
      await updateExecutionRecord(execRecordId, {
        status: 'failed',
        error: `Send failed: ${sendError.shortMessage ?? sendError.message}`,
      });
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        action: 'FAILED', reason: `TX send failed: ${sendError.shortMessage ?? sendError.message}`,
      });
      return { status: 'failed', reason: 'send_failed' };
    }

    console.log(`[executor] TX sent: ${txHash}`);

    await updateExecutionRecord(execRecordId, {
      status: 'sent', tx_hash: txHash, nonce,
      sent_at: new Date().toISOString(),
    });

    // Wait for receipt
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash, timeout: TX_TIMEOUT_MS,
    });

    if (receipt.status !== 'success') {
      console.error(`[executor] TX reverted: ${txHash}`);
      await updateExecutionRecord(execRecordId, { status: 'failed', error: `TX reverted: ${txHash}` });
      await logActivity({
        walletId, type: 'sale', asset: token, assetSymbol: symbol,
        action: 'FAILED', reason: `TX reverted: ${txHash}`, txHash,
      });
      return { status: 'failed', reason: 'tx_reverted' };
    }

    console.log(`[executor] ✓ TX confirmed at block ${receipt.blockNumber}`);

    await updateExecutionRecord(execRecordId, {
      status: 'confirmed', confirmed_at: new Date().toISOString(),
    });

    await logActivity({
      walletId, type: 'sale', asset: token, assetSymbol: symbol,
      balance: formatUnits(balance, decimals),
      estimatedValue: formatUnits(currentValue, 18),
      invested: formatUnits(invested, 18),
      action: triggerType === 'stop_loss' ? 'SELL_ALL' : 'SELL_PROFIT',
      reason: triggerType === 'stop_loss' ? 'Stop loss executed' : 'Take profit executed',
      txHash, poolFee: freshQuote.fee,
    });

    await updateAssetStatus({
      walletId, asset: token, symbol,
      action: 'SOLD',
      reason: triggerType === 'stop_loss' ? 'Stop loss executed' : 'Take profit executed',
    });

    // Activate pause (24h)
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    const newPauseUntil = Number(block.timestamp) + PAUSE_SECONDS;
    const currentState = await getRuntimeState(walletId);
    const existingPause = currentState ? Number(currentState.pause_until) : 0;
    const finalPause = Math.max(existingPause, newPauseUntil);

    await updateRuntimeState(walletId, { pause_until: finalPause });
    console.log(`[executor] Pause activated for wallet ${walletId} until ${new Date(finalPause * 1000).toISOString()}`);

    return { status: 'confirmed', txHash };

  } catch (err) {
    console.error(`[executor] Unexpected error:`, err.message);
    await updateExecutionRecord(execRecordId, { status: 'failed', error: err.message });
    return { status: 'failed', reason: err.message };
  } finally {
    await releaseLock(lockKey);
    const dedupKey = `sell:${chainId}:${contract.toLowerCase()}:${token.toLowerCase()}`;
    await clearDedup(dedupKey);
  }
}

// --------------------------------------------------
// Execute an invest job
// --------------------------------------------------

async function processInvestJob(job) {
  const { walletId, contractAddress, chainId } = job.data;

  const contract = getAddress(contractAddress);
  const lockKey = `lock:invest:${chainId}:${contract.toLowerCase()}`;

  // Ensure bot has enough BNB for gas before executing
  await ensureGasBalance();

  const locked = await acquireLock(lockKey, LOCK_TTL_SECONDS);
  if (!locked) return { status: 'skipped', reason: 'lock_held' };

  try {
    const [paused, tradingPaused] = await Promise.all([
      readContract(contract, 'paused'),
      readContract(contract, 'tradingPaused'),
    ]);

    if (paused || tradingPaused) return { status: 'skipped', reason: 'contract_paused' };

    const runtimeState = await getRuntimeState(walletId);
    if (runtimeState && Math.floor(Date.now() / 1000) < Number(runtimeState.pause_until)) {
      return { status: 'skipped', reason: 'wallet_paused' };
    }

    const usdcAddress = getAddress(await readContract(contract, 'usdc'));
    const usdcBalance = await publicClient.readContract({
      address: usdcAddress, abi: erc20Abi, functionName: 'balanceOf', args: [contract],
    });

    if (usdcBalance === 0n) return { status: 'skipped', reason: 'no_usdc' };

    console.log(`[executor] USDT balance: ${formatUnits(usdcBalance, 18)}`);

    // Minimum invest check — skip if balance < 0.1 USDT
    // Gas cost of an invest TX (~100k gas @ 1 gwei = ~0.0001 BNB ≈ $0.05)
    // is not worth it for amounts < 0.1 USDT
    if (usdcBalance < MIN_INVEST_AMOUNT) {
      console.log(
        `[executor] USDT balance (${formatUnits(usdcBalance, 18)}) < minimum (${formatUnits(MIN_INVEST_AMOUNT, 18)}) — skipping invest, not worth gas cost`
      );
      await logActivity({
        walletId, type: 'investment', action: 'SKIPPED',
        reason: `Balance too low: ${formatUnits(usdcBalance, 18)} USDT < ${formatUnits(MIN_INVEST_AMOUNT, 18)} minimum`,
      });
      return { status: 'skipped', reason: 'below_min_invest' };
    }

    await checkAgentRole(contract);

    if (DRY_RUN) {
      console.log(`[executor] [DRY RUN] Would send invest(paths, v4Pools)`);
      await logActivity({
        walletId, type: 'investment', action: 'SIMULATE_INVEST',
        reason: 'DRY_RUN — invest not executed',
      });
      return { status: 'simulated', reason: 'dry_run' };
    }

    // Build paths and v4Pools from contract config.
    // Key: if no asset has V4 pools configured, pass EMPTY arrays
    // (not arrays of empty values) so the contract uses V3 automatically.
    // This matches the test pattern: invest(new bytes[](0), new V4PoolData[][](0))
    const assets = [];
    for (let i = 0; i < 100; i++) {
      try {
        const token = await readContract(contract, 'assets', [BigInt(i)]);
        if (token && token.toLowerCase() !== '0x0000000000000000000000000000000000000000') {
          assets.push(getAddress(token));
        }
      } catch { break; }
    }

    // Check which assets have V4 pools configured on-chain
    // NOTE: explicit V3 paths are disabled — the deployed contract reverses
    // with Path_invalido() for any path >= 20 bytes (buggy getLastAddress
    // check: "length >= 20" instead of "< 20"). Until the contract is
    // redeployed, only empty paths + V4 pools are safe.
    const v4PoolsArray = [];
    const paths = [];
    let hasAnyV4 = false;

    for (const token of assets) {
      let v4Pools = [];

      try {
        v4Pools = await readContract(contract, 'getV4Pools', [token]);
        if (!v4Pools) v4Pools = [];
        if (v4Pools.length > 0) hasAnyV4 = true;
      } catch { /* no V4 pools */ }

      v4PoolsArray.push(v4Pools);
      paths.push('0x');
    }

    // Never pass explicit paths (see note above): pass [] so the contract
    // uses V3 auto-detect, or per-asset V4 pools when configured on-chain.
    const finalPaths = [];
    const finalV4Pools = hasAnyV4 ? v4PoolsArray : [];

    console.log(`[executor] Assets: ${assets.length}, V4 pools: ${hasAnyV4} (explicit paths disabled: contract Path_invalido bug)`);
    const investArgs = [finalPaths, finalV4Pools];
    console.log(`[executor] invest args: paths=${finalPaths.length}, v4Pools=${finalV4Pools.length}`);

    // Calldata real del invest (necesario para estimateGas y para firmar la TX).
    const investData = encodeFunctionData({
      abi: stockWalletAbi, functionName: 'invest', args: [finalPaths, finalV4Pools],
    });

    // ===================== PRE-CHEQUEO DE GAS =====================
    // NOTA: estimateGas normal falla con "Execution reverted 0x" cuando el
    // investexcede el cap interno de eth_call del nodo (~16.7M) — la simulación
    // muere por out-of-gas sin mensaje. Por eso medimos con eth_call e gas
    // explícito incremental (mismo resultado, sin cap del nodo).
    let measuredGas = null;
    let measureReverted = false;
    const measureAt = async (gasUnits) => {
      const res = await fetch(BSC_RPC_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call',
          params: [{ from: account.address, to: contract, data: investData, gas: '0x' + gasUnits.toString(16) }, 'latest'] }),
        signal: AbortSignal.timeout(30_000),
      }).then(r => r.json());
      if (res.error) return { ok: false, reason: String(res.error.message ?? '').slice(0, 150) };
      return { ok: true };
    };
    const MB = 1_000_000n;
    const ladder = [];
    for (let m = 4; m <= 48; m += 2) {
      const r = await measureAt(BigInt(m) * MB);
      ladder.push({ m, ok: r.ok, reason: r.reason ?? '' });
      if (r.ok) { measuredGas = BigInt(m) * MB; break; }
      // NO frenamos en reverts genéricos: varios RPCs reportan out-of-gas como
      // "execution reverted: 0x" (sin texto). Solo frenamos ante errores
      // claramente lógicos con mensaje del contrato (insufficient/paused/etc).
    }
    console.log(`[executor] Escalera de gas (eth_call, RPC ${BSC_RPC_URL.slice(8, 30)}): ` +
      ladder.map(x => `${x.m}M:${x.ok ? 'OK' : 'FAIL'}`).join(' '));
    const failAt16 = ladder.find(x => x.m === 16);
    if (failAt16 && !failAt16.ok) console.log(`[executor] Detalle 16M: ${failAt16.reason || 'execution reverted: 0x'}`);
    if (measuredGas) {
      console.log(`[executor] GAS MEDIDO (eth_call con gas explícito): mínimo que pasa ≈ ${(Number(measuredGas) / 1e6).toFixed(0)}M`);
      await logActivity({
        walletId, type: 'investment', action: 'GAS_MEASURED',
        reason: `invest() consume ~${(Number(measuredGas) / 1e6).toFixed(1)}M gas (medido con eth_call incremental). `+
          `Límite por TX en BSC: 16777216 (16.77M, EIP-7825/Osaka). `+
          (measuredGas > 16777216n ? 'EXCEDE el límite — TX imposible de minar por ningún nodo.' : 'Dentro del límite.'),
      });
    } else {
      console.warn(`[executor] No se pudo medir el gas (ningún nivel 4M-48M pasó eth_call)`);
    }
    // Pre-validación dura: si INV_TX_GAS o el gas medido exceden el cap de BSC,
    // no broadcastear TXs que es físicamente imposible minar.
    const BSC_TX_GAS_CAP = 16_777_216n; // EIP-7825 (Osaka)
    if (INV_TX_GAS > BSC_TX_GAS_CAP) {
      const msg = `INVEST BLOQUEADO: INV_TX_GAS=${INV_TX_GAS} excede el límite de gas por TX de BSC ` +
        `(${BSC_TX_GAS_CAP} = 16.77M, EIP-7825/Osaka). La TX no puede ser minada por ningún nodo. ` +
        `Solución: setGasToken(USDC) + removeAsset en el contrato para bajar el gas del invest bajo 16.77M.` +
        (measuredGas ? ` Gas real del invest actual: ~${(Number(measuredGas)/1e6).toFixed(1)}M.` : '');
      console.error(`[executor] ${msg}`);
      await rollbackNonce(chainId, account.address);
      await logActivity({ walletId, type: 'investment', action: 'BLOCKED', reason: msg });
      return { status: 'failed', reason: 'inv_tx_gas_exceeds_bsc_cap' };
    }
    // =================== FIN PRE-CHEQUEO DE GAS ====================

    let nonce = await getNextNonce(publicClient, chainId, account.address);

    let request;
    try {
      const simResult = await publicClient.simulateContract({
        address: contract,
        abi: stockWalletAbi,
        functionName: 'invest',
        args: [finalPaths, finalV4Pools],
        account,
      });
      request = simResult.request;
    } catch (simError) {
      console.error(`[executor] Invest simulation failed:`, simError.shortMessage ?? simError.message);
      await rollbackNonce(chainId, account.address);
      await logActivity({
        walletId, type: 'investment', action: 'FAILED',
        reason: `Invest simulation reverted: ${simError.shortMessage ?? simError.message}`,
      });
      return { status: 'failed', reason: 'simulation_reverted' };
    }

    // The invest executes N swaps in one call (~23M gas measured via QuoterV2).
    // Public BSC nodes cap eth_estimateGas at 16,777,216 → writeContract without
    // an explicit gas always reverts with "gas required exceeds allowance".
    // Passing gas explicitly skips the node-side estimate.
    // INV_TX_GAS viene de config.js (default 4M — gas real medido ~3.3M)

    // NOTA: investData ya está definido arriba (antes del pre-chequeo de gas).
    // La request de simulateContract NO trae `to`/`data` — por eso firmamos
    // calldata concreto, no ...request.

    let receipt;
    let txHash;
    const INVEST_ATTEMPTS = 3;
    resetGasBump();
    for (let attempt = 1; attempt <= INVEST_ATTEMPTS; attempt++) {
      try {
        const gasPriceWei = await getMinGasPrice();
        // Firmar + fan-out a todos los RPCs + verificar propagación.
        // Un solo nodo puede aceptar la TX y descartarla silenciosamente.
        txHash = await broadcastTxWithFanout({
          to: contract, data: investData, nonce, gas: INV_TX_GAS, gasPrice: gasPriceWei,
        });
        let propagated = await verifyPropagation(txHash);
        let bump = 1n;
        for (let i = 0; i < 3 && !propagated; i++) {
          bump *= BigInt(Math.round(GAS_BUMP_FACTOR * 100));
          console.warn(`[executor] TX no propagada — rebroadcast con gas x${bump / 100n}`);
          txHash = await broadcastTxWithFanout({
            to: contract, data: investData, nonce, gas: INV_TX_GAS, gasPrice: (gasPriceWei * bump) / 100n,
          });
          propagated = await verifyPropagation(txHash);
        }
        if (!propagated) throw new Error(`TX ${txHash} no se propagó a ningún RPC tras 4 intentos`);
        console.log(`[executor] Invest TX sent (attempt ${attempt}): ${txHash}`);

        try {
          receipt = await publicClient.waitForTransactionReceipt({
            hash: txHash, timeout: TX_TIMEOUT_MS,
          });
        } catch (waitErr) {
          // Timeout sin recibo = la TX nunca minó. Diagnóstico real:
          if (INV_TX_GAS > BSC_TX_GAS_CAP) {
            console.error(
              `[executor] DIAGNOSTICO: INV_TX_GAS (${INV_TX_GAS}) excede el limite de gas por TX de BSC ` +
              `(${BSC_TX_GAS_CAP} — EIP-7825/Osaka). La TX NO PUEDE SER MINADA por ningun nodo; ` +
              `los RPCs que la aceptaron la descartan del mempool. "Timed out" es el sintoma, no la causa.`
            );
          }
          const stillThere = await verifyPropagation(txHash);
          console.error(
            `[executor] Timeout esperando recibo de ${txHash}: la TX ${stillThere ? 'sigue en mempool (stuck)' : 'FUE DESCARTADA de todos los RPCs (nunca minara)'}`
          );
          throw waitErr;
        }
        if (receipt.status === 'success') break;

        // The TX was mined and reverted. Reverting attempts consume gas —
        // only retry if this was not the final attempt.
        console.error(`[executor] Invest TX reverted: ${txHash} (attempt ${attempt})`);
        // Detalle completo del revert: gas provisto, gas quemado, % y motivo
        const gasUsed = receipt.gasUsed ?? 0n;
        const gasProvided = BigInt(gas);
        const gasPct = gasProvided > 0n ? `${((gasUsed * 100n) / gasProvided).toString()}%` : '?';
        let revertReason = '';
        try {
          const simErr = await publicClient.simulateContract({
            address: contract, abi: stockWalletAbi, functionName: 'invest',
            args: [finalPaths, finalV4Pools], account,
          });
          revertReason = ' (replay OK — el revert fue transitorio/slippage)';
        } catch (e) {
          revertReason = ` — motivo: ${e.shortMessage ?? e.message}`.slice(0, 300);
        }
        const revertDetail =
          `Invest TX reverted | attempt ${attempt} | tx: ${txHash} | ` +
          `gas provisto: ${gasProvided.toString()} | gas consumido: ${gasUsed.toString()} (${gasPct}) | ` +
          `nonce: ${nonce}${revertReason}`;
        console.error(`[executor] ${revertDetail}`);
        if (attempt === INVEST_ATTEMPTS) {
          await logActivity({
            walletId, type: 'investment', action: 'FAILED',
            reason: revertDetail, txHash,
          });
          return { status: 'failed', reason: revertDetail };
        }
      } catch (sendError) {
        console.error(`[executor] Invest send error (attempt ${attempt}):`, sendError.shortMessage ?? sendError.message);
        // nonce too low => Redis quedó detrás del chain (TX de otra fuente minó
        // con nuestro nonce). Forzar resync y reintentar con nonce fresco.
        if (/nonce too low/i.test(sendError.message ?? '')) {
          console.warn(`[executor] nonce too low — resync desde chain y reintento con nonce fresco`);
          forceResync(chainId, account.address);
          nonce = await getNextNonce(publicClient, chainId, account.address);
        } else {
          // Bump gas so the retry replaces the stuck TX same-nonce.
          nextGasBump();
        }
        if (attempt === INVEST_ATTEMPTS) {
          await logActivity({
            walletId, type: 'investment', action: 'FAILED',
            reason: `Invest send failed: ${sendError.shortMessage ?? sendError.message}`,
          });
          return { status: 'failed', reason: sendError.shortMessage ?? sendError.message };
        }
      }
      // Backoff entre intentos — los reverts transitorios (slippage, liquidity)
      // se resuelven dejando pasar un par de bloques.
      await new Promise((r) => setTimeout(r, 15_000));
    }

    if (receipt.status !== 'success') {
      await logActivity({
        walletId, type: 'investment', action: 'FAILED',
        reason: 'Invest TX reverted after all attempts',
      });
      return { status: 'failed', reason: 'tx_reverted' };
    }

    console.log(`[executor] ✓ Invest confirmed at block ${receipt.blockNumber}`);

    await logActivity({
      walletId, type: 'investment', action: 'INVEST',
      reason: 'Investment executed after deposit', txHash,
    });

    return { status: 'confirmed', txHash };
  } catch (err) {
    console.error(`[executor] Invest error:`, err.message);
    await logActivity({
      walletId, type: 'investment', action: 'FAILED',
      reason: `Invest error: ${err.message}`,
    });
    return { status: 'failed', reason: err.message };
  } finally {
    await releaseLock(lockKey);
  }
}

// --------------------------------------------------
// Watchdog de TXs pegadas
// --------------------------------------------------
// Lección invest 0xfef2b5ee: una TX pegada con nonce N bloquea TODO el
// stream de TXs (los SL/TP detrás nunca minan) y los reintentos del executor
// bump-ean la operación completa (3M gas) cuando bastaba cancelar barato.
// Cada 5 min: si hay TXs pendientes sin minar por > STUCK_TX_MINUTES,
// envía una TX nula (self-transfer, 21k gas) same-nonce con gasPrice bumped
// para despegar/cancelar la cola, y fuerza resync del nonce manager.
const STUCK_TX_MINUTES = Number(process.env.STUCK_TX_MINUTES ?? '10');
const WATCHDOG_INTERVAL_MS = Number(process.env.WATCHDOG_INTERVAL_MS ?? '300000');
let _watchdogRunning = false;

async function stuckTxWatchdog() {
  if (_watchdogRunning || DRY_RUN) return;
  _watchdogRunning = true;
  try {
    const [mined, pending] = await Promise.all([
      publicClient.getTransactionCount({ address: account.address }),
      publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    ]);
    if (pending <= mined) return; // nada pegado

    console.warn(
      `[watchdog] TXs pendientes: pending=${pending} mined=${mined} — verificando antigüedad`
    );

    // ¿La TX pegada más vieja lleva más de STUCK_TX_MINUTES esperando?
    // Consultamos la TX con nonce `mined` en el pool primario; si existe con
    // blockNumber null y ya no se propaga a los demás RPCs, está huerfana.
    const stuckTxs = [];
    for (let n = mined; n < pending; n++) stuckTxs.push(n);
    // Marca de tiempo persistida en Redis: primera vez que vimos pendiente>mined.
    const now = Date.now();
    const stuckSinceKey = `watchdog:stuck-since:${CHAIN_ID}:${account.address.toLowerCase()}`;
    const stuckSince = await redis.get(stuckSinceKey);
    if (!stuckSince) {
      await redis.set(stuckSinceKey, String(now), 'EX', 2 * 60 * 60);
      console.log(`[watchdog] Marcando inicio de stuck (${stuckTxs.length} TXs, nonces ${mined}-${pending - 1})`);
      return;
    }

    const stuckMs = now - parseInt(stuckSince, 10);
    if (stuckMs < STUCK_TX_MINUTES * 60_000) return; // aún dentro de la ventana

    // Confirmar que sigue pegado (re-check)
    const stillPending = await publicClient.getTransactionCount({
      address: account.address, blockTag: 'pending',
    });
    if (stillPending <= mined) {
      await redis.del(stuckSinceKey);
      return;
    }

    console.error(
      `[watchdog] Stuck >${STUCK_TX_MINUTES}min (nonces ${mined}-${stillPending - 1}) — cancelando con TX nula bumped`
    );

    // Reemplazo barato: TX nula same-nonce (self-transfer, 0 value) con
    // gasPrice = +10% sobre lo que sea que esté en el pool. 21k gas.
    const bumpedGwei = Math.min(3.0, Math.max(MIN_GAS_PRICE_GWEI * 2, 1.0));
    const gasPrice = BigInt(Math.round(bumpedGwei * 1e9));
    const serialized = await account.signTransaction({
      to: account.address, value: 0n, data: '0x',
      nonce: mined, gas: 21_000n, gasPrice, chainId: CHAIN_ID, type: 'legacy',
    });
    const txHash = keccak256(serialized);

    const results = await Promise.allSettled(
      rpcChain.map((url) =>
        fetch(url, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [serialized] }),
          signal: AbortSignal.timeout(15_000),
        }).then((r) => r.json())
      )
    );
    const okCount = results.filter((r) => r.status === 'fulfilled' && !r.value?.error).length;
    console.log(`[watchdog] TX nula de cancelación broadcast: ${txHash} (${okCount}/${rpcChain.length} RPCs)`);

    // Esperar confirmación de la cancelación (o timeout) y resync del nonce
    try {
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: 90_000 });
      console.log(`[watchdog] Cancelación minada en bloque ${receipt.blockNumber} — nonce liberado`);
    } catch (e) {
      console.error(`[watchdog] Cancelación sin confirmar: ${e.message?.slice(0, 100)}`);
    }
    forceResync(CHAIN_ID, account.address);
    await redis.del(stuckSinceKey);
  } catch (err) {
    console.error('[watchdog] Error:', err.message?.slice(0, 150));
  } finally {
    _watchdogRunning = false;
  }
}

// --------------------------------------------------
// Health check
// --------------------------------------------------

import { createServer } from 'http';

const healthServer = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'executor', timestamp: Date.now() }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

const HEALTH_PORT = Number(process.env.HEALTH_PORT || '3003');

// --------------------------------------------------
// Startup
// --------------------------------------------------

async function main() {
  console.log('[executor] Starting...');
  console.log(`[executor] RPC: ${BSC_RPC_URL}`);
  console.log(`[executor] Chain: BNB Chain (BSC, chainId: ${CHAIN_ID})`);
  console.log(`[executor] Signer: ${account.address}`);
  console.log(`[executor] Concurrency: ${EXECUTOR_CONCURRENCY}`);
  console.log(`[executor] DRY_RUN: ${DRY_RUN}`);

  await initDB();

  const chainId = await publicClient.getChainId();
  if (chainId !== CHAIN_ID) {
    throw new Error(`Chain ID ${chainId}; expected BSC ${CHAIN_ID}`);
  }
  console.log(`[executor] Connected to BNB Chain (chainId: ${chainId})`);

  forceResync(chainId, account.address);

  // Watchdog de TXs pegadas (cada 5 min)
  setInterval(stuckTxWatchdog, WATCHDOG_INTERVAL_MS).unref();

  healthServer.listen(HEALTH_PORT, () => {
    console.log(`[executor] Health check on :${HEALTH_PORT}/health`);
  });

  const worker = new Worker(
    QUEUE_NAMES.EXECUTION,
    async (job) => {
      console.log(`[executor] Job ${job.id}: ${job.name}`);
      if (job.name === 'execute-sale') return processSellJob(job);
      if (job.name === 'execute-invest') return processInvestJob(job);
      console.warn(`[executor] Unknown job type: ${job.name}`);
    },
    {
      connection: redis,
      concurrency: EXECUTOR_CONCURRENCY,
    }
  );

  worker.on('completed', (job, result) => {
    console.log(`[executor] Job ${job.id} completed: ${result?.status || 'done'}`);
  });

  worker.on('failed', (job, err) => {
    console.error(`[executor] Job ${job?.id} failed:`, err.message);
  });

  worker.on('error', (err) => {
    console.error('[executor] Worker error:', err.message);
  });

  console.log('[executor] Worker started, waiting for jobs...');

  const shutdown = async () => {
    console.log('[executor] Shutting down...');
    await worker.close();
    healthServer.close();
    await redis.quit();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  console.error('[executor] Fatal:', err);
  process.exit(1);
});
