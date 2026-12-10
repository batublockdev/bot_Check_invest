import 'dotenv/config';

import {
  createPublicClient,
  createWalletClient,
  http,
  getAddress,
  formatUnits,
} from 'viem';

import { privateKeyToAccount } from 'viem/accounts';
import { bsc } from 'viem/chains';

import {
  stockWalletAbi,
  erc20Abi,
  quoterV2Abi,
  assetDepositedEvent,
  assetSoldEvent,
  stopLossTriggeredEvent,
  takeProfitTriggeredEvent,
} from './abi.js';

import {
  initDB,
  loadState,
  saveState,
  initState,
  closeDB,
  logActivity,
  updateAssetStatus,
  purgeOldActivity,
} from './db.js';

// --------------------------------------------------
// CONFIGURATION
// --------------------------------------------------

const {
  STOCKWALLET_ADDRESS,
  UNISWAP_QUOTER_ADDRESS,
  BOT_PRIVATE_KEY,
  DRY_RUN: DRY_RUN_ENV = 'true',
  POLL_INTERVAL_MS: POLL_ENV = '15000',
  BLOCK_RANGE: RANGE_ENV = '1000',
} = process.env;

if (!STOCKWALLET_ADDRESS) {
  throw new Error('STOCKWALLET_ADDRESS missing in .env');
}

if (!UNISWAP_QUOTER_ADDRESS) {
  throw new Error('UNISWAP_QUOTER_ADDRESS missing in .env');
}

if (!BOT_PRIVATE_KEY || !/^0x[0-9a-fA-F]{64}$/.test(BOT_PRIVATE_KEY)) {
  throw new Error('BOT_PRIVATE_KEY missing or invalid.');
}

const STOCK_ADDRESS = getAddress(STOCKWALLET_ADDRESS);
const QUOTER_ADDRESS = getAddress(UNISWAP_QUOTER_ADDRESS);
const MIN_INVEST_USDT = 1n;
const MIN_INVEST_HUMAN = '0.01';
const DRY_RUN = DRY_RUN_ENV.toLowerCase() === 'true';
const POLL_INTERVAL_MS = Number(POLL_ENV);
const BLOCK_RANGE = BigInt(RANGE_ENV);

const PAUSE_SECONDS = 24 * 60 * 60;
const BPS = 10_000n;
const FEE_TIERS = [100, 500, 3000, 10000];

if (
  !Number.isFinite(POLL_INTERVAL_MS) ||
  POLL_INTERVAL_MS < 1000
) {
  throw new Error('POLL_INTERVAL_MS must be at least 1000.');
}

if (BLOCK_RANGE < 1n) {
  throw new Error('BLOCK_RANGE must be greater than zero.');
}

const account = privateKeyToAccount(BOT_PRIVATE_KEY);

const publicClient = createPublicClient({
  chain: bsc,
  transport: http(BSC_RPC_URL),
});

const walletClient = createWalletClient({
  account,
  chain: bsc,
  transport: http(BSC_RPC_URL),
});

let busy = false;
let state = null;
let lastPurgeTime = 0;
const PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000; // Purge old logs every 6 hours

// --------------------------------------------------
// PERSISTENT STATE (PostgreSQL)
// --------------------------------------------------

function eventKey(log) {
  return `${log.transactionHash}-${log.logIndex}`;
}

function isPaused() {
  return Math.floor(Date.now() / 1000) < state.pauseUntil;
}

function logPauseStatus() {
  if (isPaused()) {
    console.log(
      `Pause active. ${state.pauseUntil - Math.floor(Date.now() / 1000)} seconds remaining.`
    );
  }
}

async function initialize() {
  await initDB();
  await purgeOldActivity();

  state = await loadState();

  if (state) {
    const lastBlock = BigInt(state.lastProcessedBlock);
    const latestBlock = await publicClient.getBlockNumber();

    // If lastProcessedBlock is 0 or unreasonably old, start from current block.
    // This prevents scanning millions of historical blocks on first run.
    if (lastBlock === 0n || (latestBlock - lastBlock) > BigInt(BLOCK_RANGE * 100n)) {
      console.log(`Last block ${lastBlock} is too old or zero. Resetting to current block ${latestBlock}.`);
      state.lastProcessedBlock = latestBlock.toString();
      await saveState(state);
    }

    console.log(`State loaded from DB. Last block: ${state.lastProcessedBlock}.`);
    return;
  }

  // First startup: don't process historical deposits.
  const latestBlock = await publicClient.getBlockNumber();

  await initState(latestBlock.toString());
  state = await loadState();

  console.log(`State initialized at block ${latestBlock}.`);
}

// --------------------------------------------------
// AUTOMATIC 24-HOUR PAUSE
// --------------------------------------------------

async function activatePauseFromBlock(blockNumber) {
  const block = await publicClient.getBlock({ blockNumber });
  const eventTimestamp = Number(block.timestamp);

  const newPauseUntil = eventTimestamp + PAUSE_SECONDS;

  state.pauseUntil = Math.max(state.pauseUntil, newPauseUntil);
  await saveState(state);

  const pauseDate = new Date(state.pauseUntil * 1000).toISOString();
  console.log(`Pause activated until ${pauseDate}`);

  await logActivity({
    type: 'pause',
    action: 'PAUSE',
    reason: `Pause activated from block ${blockNumber} until ${pauseDate}`,
  });
}

async function activatePauseFromReceipt(receipt) {
  const block = await publicClient.getBlock({
    blockNumber: receipt.blockNumber,
  });

  state.pauseUntil = Math.max(
    state.pauseUntil,
    Number(block.timestamp) + PAUSE_SECONDS,
  );

  await saveState(state);

  const pauseDate = new Date(state.pauseUntil * 1000).toISOString();
  console.log(`Pause activated after sale until ${pauseDate}`);

  await logActivity({
    type: 'pause',
    action: 'PAUSE',
    reason: `Pause activated after sale until ${pauseDate}`,
    txHash: receipt.transactionHash,
  });
}

// --------------------------------------------------
// UNISWAP V3 QUOTING
// --------------------------------------------------

async function quoteBest(tokenIn, tokenOut, amountIn) {
  let best = null;

  for (const fee of FEE_TIERS) {
    try {
      const result = await publicClient.readContract({
        address: QUOTER_ADDRESS,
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
      // Pool at this fee tier may not exist or have liquidity.
    }
  }

  if (!best) {
    throw new Error(`Could not quote ${tokenIn} -> ${tokenOut}`);
  }

  return best;
}

// --------------------------------------------------
// AUTOMATIC INVESTMENT ON DEPOSIT
// --------------------------------------------------

async function investAfterDeposit(log) {
  console.log('Deposit detected:', {
    user: log.args.user,
    token: log.args.token,
    amountDeposited: log.args.amountDeposited?.toString(),
    block: log.blockNumber?.toString(),
  });

  if (isPaused()) {
    console.log('Investment skipped: pause is active.');
    return;
  }

  if (DRY_RUN) {
    console.log('[DRY RUN] Not sending invest([]).');
    await logActivity({
      type: 'deposit',
      action: 'SIMULATE_INVEST',
      asset: log.args.token,
      reason: `Deposit from ${log.args.user} — DRY_RUN mode`,
    });
    return;
  }

  await checkAgentRole();

  const { request } = await publicClient.simulateContract({
    address: STOCK_ADDRESS,
    abi: stockWalletAbi,
    functionName: 'invest',
    args: [[]],
    account,
  });

  const block = await publicClient.getBlock({ blockTag: 'latest' });
  const baseGwei = block.baseFeePerGas ? Number(block.baseFeePerGas) / 1e9 : 0;
  const gasPrice = BigInt(Math.round(Math.max(1.5, baseGwei * 2 + 0.5) * 1e9));
  const hash = await walletClient.writeContract({ ...request, gasPrice });

  console.log('Investment sent:', hash);

  const receipt = await publicClient.waitForTransactionReceipt({ hash });

  if (receipt.status !== 'success') {
    throw new Error(`Investment reverted: ${hash}`);
  }

  console.log(
    `Investment confirmed at block ${receipt.blockNumber}.`
  );

  await logActivity({
    type: 'investment',
    action: 'INVEST',
    asset: log.args.token,
    reason: `Deposit from ${log.args.user}`,
    txHash: hash,
  });
}

// --------------------------------------------------
// READ REGISTERED ASSETS
// --------------------------------------------------

async function getRegisteredAssets() {
  const assets = [];

  for (let i = 0; i < 100; i++) {
    try {
      const token = await readStock('assets', [BigInt(i)]);

      if (
        token &&
        token.toLowerCase() !==
        '0x0000000000000000000000000000000000000000'
      ) {
        assets.push(getAddress(token));
      }
    } catch (error) {
      const message = String(error?.shortMessage ?? error?.message ?? '');

      if (/network|timeout|rate|429|server error/i.test(message)) {
        throw error;
      }

      // Array getter out of range: done scanning.
      break;
    }
  }

  if (assets.length === 100) {
    console.warn('Warning: reached the 100-asset limit.');
  }

  return [...new Set(assets)];
}

// --------------------------------------------------
// EVALUATE AND EXECUTE AUTOMATIC SALES
// --------------------------------------------------

async function processToken(token, baseToken, baseDecimals) {
  if (isPaused()) return 'PAUSED';

  const [
    symbol,
    decimals,
    balance,
    position,
    config,
  ] = await Promise.all([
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

    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [STOCK_ADDRESS],
    }),

    readStock('assetPosition', [token]),

    readStock('assetConfig', [token]),
  ]);

  const invested = BigInt(position[1]);
  const stopLossBps = BigInt(config[1]);
  const takeProfitBps = BigInt(config[2]);

  console.log(`\nAsset: ${symbol} (${token})`);

  if (balance === 0n || invested === 0n) {
    console.log('No balance or registered investment; skipping.');
    return 'IGNORE';
  }

  const quote = await quoteBest(token, baseToken, balance);
  const currentValue = quote.amountOut;

  const belowStop =
    stopLossBps > 0n &&
    currentValue * BPS <= invested * stopLossBps;

  const aboveTake =
    takeProfitBps > 0n &&
    currentValue * BPS >= invested * takeProfitBps;

  let action = 'IGNORE';

  if (belowStop) {
    action = 'SELL_ALL';
  } else if (aboveTake) {
    action = 'SELL_PROFIT';
  }

  console.log(
    `  Balance: ${formatUnits(balance, decimals)} ${symbol}`
  );

  console.log(
    `  Estimated value: ${formatUnits(currentValue, baseDecimals)} base token`
  );

  console.log(
    `  Invested: ${formatUnits(invested, baseDecimals)} base token`
  );

  console.log(`  Quoted pool fee: ${quote.fee}`);
  console.log(`  Action: ${action}`);

  // Update latest asset status (UPSERT — single row per token)
  await updateAssetStatus({
    asset: token,
    symbol,
    balance: formatUnits(balance, decimals),
    estimatedValue: formatUnits(currentValue, baseDecimals),
    invested: formatUnits(invested, baseDecimals),
    poolFee: quote.fee,
    action: action === 'IGNORE' ? 'HOLD' : action,
    reason: belowStop ? 'Stop loss triggered' : aboveTake ? 'Take profit triggered' : 'Within thresholds',
  });

  if (action === 'IGNORE') return action;

  // The contract calculates how much to sell.
  // The bot only decides when to attempt the sale.
  if (DRY_RUN) {
    console.log(`[DRY RUN] Would attempt selltoken(${token}, '0x').`);
    await logActivity({
      type: 'sale',
      asset: token,
      assetSymbol: symbol,
      balance: formatUnits(balance, decimals),
      estimatedValue: formatUnits(currentValue, baseDecimals),
      invested: formatUnits(invested, baseDecimals),
      action: action,
      poolFee: quote.fee,
      reason: `DRY_RUN mode — ${belowStop ? 'Stop loss triggered' : 'Take profit triggered'}`,
    });
    return action;
  }

  if (isPaused()) {
    console.log('Sale cancelled: pause is active.');
    await logActivity({
      type: 'sale',
      asset: token,
      assetSymbol: symbol,
      action: 'PAUSE',
      reason: 'Pause is active — sale cancelled',
    });
    return 'PAUSED';
  }

  await checkAgentRole();

  const { request } = await publicClient.simulateContract({
    address: STOCK_ADDRESS,
    abi: stockWalletAbi,
    functionName: 'selltoken',
    args: [token, '0x', []],
    account,
  });

  const block2 = await publicClient.getBlock({ blockTag: 'latest' });
  const baseGwei2 = block2.baseFeePerGas ? Number(block2.baseFeePerGas) / 1e9 : 0;
  const gasPrice2 = BigInt(Math.round(Math.max(1.5, baseGwei2 * 2 + 0.5) * 1e9));
  const hash = await walletClient.writeContract({ ...request, gasPrice: gasPrice2 });

  console.log('Sale sent:', hash);

  const receipt = await publicClient.waitForTransactionReceipt({ hash });

  if (receipt.status !== 'success') {
    throw new Error(`Sale reverted: ${hash}`);
  }

  console.log(`Sale confirmed at block ${receipt.blockNumber}.`);

  await logActivity({
    type: 'sale',
    asset: token,
    assetSymbol: symbol,
    action: action,
    balance: formatUnits(balance, decimals),
    estimatedValue: formatUnits(currentValue, baseDecimals),
    invested: formatUnits(invested, baseDecimals),
    reason: belowStop ? 'Stop loss triggered' : 'Take profit triggered',
    txHash: hash,
    poolFee: quote.fee,
  });

  await updateAssetStatus({
    asset: token,
    symbol,
    action: 'SOLD',
    reason: belowStop ? 'Stop loss executed' : 'Take profit executed',
  });

  // Pause immediately, without waiting for the next log cycle.
  await activatePauseFromReceipt(receipt);

  return 'SOLD';
}

async function checkUsdtBalanceTrigger() {
  if (isPaused()) {
    console.log('Pause active: not investing.');
    return;
  }

  const token = getAddress(await readStock('usdc'));

  const [balance, decimals, symbol] = await Promise.all([
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [STOCK_ADDRESS],
    }),
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'decimals',
    }),
    publicClient.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'symbol',
    }).catch(() => 'USDT'),
  ]);

  const minimum = BigInt(
    Math.round(Number(MIN_INVEST_HUMAN) * 10 ** Number(decimals))
  );

  console.log(
    `Current balance: ${formatUnits(balance, decimals)} ${symbol}`
  );

  await updateAssetStatus({
    asset: token,
    symbol,
    balance: formatUnits(balance, decimals),
    estimatedValue: formatUnits(balance, decimals),
    invested: '0',
    action: balance < minimum ? 'HOLD' : 'INVEST_READY',
    reason: balance < minimum
      ? `Balance below minimum of ${MIN_INVEST_HUMAN} ${symbol}`
      : 'Ready to invest',
  });

  if (balance < minimum) {
    console.log(`Balance below minimum of ${MIN_INVEST_HUMAN} ${symbol}.`);
    return;
  }

  if (DRY_RUN) {
    console.log('[DRY RUN] Balance meets minimum; not sending investment.');
    await logActivity({
      type: 'investment',
      asset: token,
      assetSymbol: symbol,
      balance: formatUnits(balance, decimals),
      action: 'SIMULATE_INVEST',
      reason: 'DRY_RUN — balance meets minimum but not investing',
    });
    return;
  }

  await checkAgentRole();

  const { request } = await publicClient.simulateContract({
    address: STOCK_ADDRESS,
    abi: stockWalletAbi,
    functionName: 'invest',
    args: [[]],
    account,
  });

  const block3 = await publicClient.getBlock({ blockTag: 'latest' });
  const baseGwei3 = block3.baseFeePerGas ? Number(block3.baseFeePerGas) / 1e9 : 0;
  const gasPrice3 = BigInt(Math.round(Math.max(1.5, baseGwei3 * 2 + 0.5) * 1e9));
  // Gas real medido del invest: ~3.3M (ver config.js INV_TX_GAS)
  const hash = await walletClient.writeContract({ ...request, gas: 4_000_000n, gasPrice: gasPrice3 });
  console.log('Balance-triggered investment sent:', hash);

  const receipt = await publicClient.waitForTransactionReceipt({ hash });

  if (receipt.status !== 'success') {
    throw new Error(`Investment reverted: ${hash}`);
  }

  console.log('Investment confirmed.');

  await logActivity({
    type: 'investment',
    asset: token,
    assetSymbol: symbol,
    balance: formatUnits(balance, decimals),
    action: 'INVEST',
    reason: 'Balance threshold reached',
    txHash: hash,
  });
}

async function runSellCycle() {
  if (isPaused()) {
    logPauseStatus();
    console.log('Automatic sales suspended.');
    return;
  }

  const baseToken = getAddress(await readStock('usdc'));

  const baseDecimals = await publicClient.readContract({
    address: baseToken,
    abi: erc20Abi,
    functionName: 'decimals',
  });

  const assets = await getRegisteredAssets();

  console.log(`Registered assets: ${assets.length}`);

  for (const token of assets) {
    if (isPaused()) {
      console.log('Pause active; stopping asset scan.');
      break;
    }

    try {
      const result = await processToken(token, baseToken, baseDecimals);

      // Don't sell other assets after executing a sale.
      if (result === 'SOLD' || result === 'PAUSED') break;
    } catch (error) {
      console.error(
        `Error processing ${token}:`,
        error.shortMessage ?? error.message
      );
    }
  }
}

// --------------------------------------------------
// CONTRACT EVENT LISTENING
// --------------------------------------------------

async function fetchLogs(fromBlock, toBlock) {
  const [
    deposits,
    sold,
    stopLoss,
    takeProfit,
  ] = await Promise.all([
    publicClient.getLogs({
      address: STOCK_ADDRESS,
      event: assetDepositedEvent,
      fromBlock,
      toBlock,
    }),

    publicClient.getLogs({
      address: STOCK_ADDRESS,
      event: assetSoldEvent,
      fromBlock,
      toBlock,
    }),

    publicClient.getLogs({
      address: STOCK_ADDRESS,
      event: stopLossTriggeredEvent,
      fromBlock,
      toBlock,
    }),

    publicClient.getLogs({
      address: STOCK_ADDRESS,
      event: takeProfitTriggeredEvent,
      fromBlock,
      toBlock,
    }),
  ]);

  const logs = [
    ...deposits.map((log) => ({ ...log, kind: 'deposit' })),
    ...sold.map((log) => ({ ...log, kind: 'sale' })),
    ...stopLoss.map((log) => ({ ...log, kind: 'sale' })),
    ...takeProfit.map((log) => ({ ...log, kind: 'sale' })),
  ];

  logs.sort((a, b) => {
    const blockA = a.blockNumber ?? 0n;
    const blockB = b.blockNumber ?? 0n;

    if (blockA !== blockB) return blockA < blockB ? -1 : 1;

    const indexA = a.logIndex ?? 0;
    const indexB = b.logIndex ?? 0;

    return indexA - indexB;
  });

  return logs;
}

async function processRange(fromBlock, toBlock) {
  const logs = await fetchLogs(fromBlock, toBlock);

  for (const log of logs) {
    const key = eventKey(log);

    if (state.processedEvents.includes(key)) continue;

    if (log.kind === 'sale') {
      await activatePauseFromBlock(log.blockNumber);

      console.log('Sale event detected; pause activated.');

      // Guardar la venta detectada on-chain en stockwallet_activity
      // con el tx_hash real para que el frontend pueda linkear a Celoscan
      const saleTxHash = log.transactionHash;
      const saleAction = (() => {
        // Determinar si fue stop-loss o take-profit según el evento
        const topics = log.topics || [];
        const stopLossTopic = '0x053aab64f7d174599dcbd068de0d9d09566079ea61e26a2072285e4f3cc90adc'; // StopLossTriggered
        const takeProfitTopic = '0x...'; // TakeProfitTriggered se identifica por el event name
        if (topics[0]?.toLowerCase() === stopLossTopic) return 'SELL_ALL';
        return 'SELL_PROFIT';
      })();

      // Extraer datos del evento según el tipo
      const eventData = log.args || {};
      const tokenSold = eventData.token || eventData.amountSold?.toString() || null;
      const amountSold = eventData.amountSold?.toString() || null;
      const amountOut = eventData.amountOut?.toString() || eventData.usdcReceived?.toString() || null;
      const invested = eventData.invested?.toString() || null;

      await logActivity({
        type: 'sale',
        asset: eventData.token || null,
        assetSymbol: eventData.token || null,
        action: saleAction,
        balance: amountSold,
        estimatedValue: amountOut,
        invested: invested,
        reason: saleAction === 'SELL_ALL'
          ? 'Stop loss triggered — detected from on-chain event'
          : 'Take profit triggered — detected from on-chain event',
        txHash: saleTxHash,
      });

      console.log(`  Sale logged: ${saleAction} | TX: ${saleTxHash}`);
    } else if (log.kind === 'deposit') {
      await investAfterDeposit(log);
    }

    state.processedEvents.push(key);

    if (state.processedEvents.length > 5000) {
      state.processedEvents = state.processedEvents.slice(-3000);
    }

    await saveState(state);
  }

  state.lastProcessedBlock = toBlock.toString();
  await saveState(state);
}

async function syncEvents() {
  const latestBlock = await publicClient.getBlockNumber();

  let fromBlock = BigInt(state.lastProcessedBlock) + 1n;

  while (fromBlock <= latestBlock) {
    const toBlock =
      fromBlock + BLOCK_RANGE - 1n < latestBlock
        ? fromBlock + BLOCK_RANGE - 1n
        : latestBlock;

    await processRange(fromBlock, toBlock);

    fromBlock = toBlock + 1n;
  }
}

// --------------------------------------------------
// CONTRACT READ HELPER
// --------------------------------------------------

async function readStock(functionName, args = []) {
  return publicClient.readContract({
    address: STOCK_ADDRESS,
    abi: stockWalletAbi,
    functionName,
    args,
  });
}

async function checkAgentRole() {
  const role = await readStock('ADGENT_ROLE');

  const authorized = await readStock('hasRole', [
    role,
    account.address,
  ]);

  if (!authorized) {
    throw new Error(
      `Account ${account.address} does not have ADGENT_ROLE.`
    );
  }

  return true;
}

// --------------------------------------------------
// MAIN LOOP
// --------------------------------------------------

async function runOnce() {
  if (busy) return;

  busy = true;

  try {
    const chainId = await publicClient.getChainId();

    if (chainId !== 56) {
      throw new Error(
        `Chain ID ${chainId}; expected BSC 56.`
      );
    }

    // 1. Detect new events, including deposits.
    await syncEvents();

    // 2. Check if there's base token balance to invest.
    if (!isPaused()) {
      await checkUsdtBalanceTrigger();
    } else {
      logPauseStatus();
    }

    // 3. Evaluate stop-loss and take-profit.
    if (!isPaused()) {
      await runSellCycle();
    }

    // 4. Periodic purge of obsolete DB logs.
    if (Date.now() - lastPurgeTime > PURGE_INTERVAL_MS) {
      lastPurgeTime = Date.now();
      await purgeOldActivity().catch((err) =>
        console.error('[DB] Periodic purge error:', err.message)
      );
    }

  } catch (error) {
    console.error(
      '[ERROR]',
      error.shortMessage ?? error.message
    );
  } finally {
    busy = false;
  }
}

async function main() {
  console.log('Starting StockWallet Bot...');
  console.log('Contract:', STOCK_ADDRESS);
  console.log('Bot account:', account.address);
  console.log('DRY_RUN:', DRY_RUN);
  await initialize();

  const chainId = await publicClient.getChainId();

  if (chainId !== 56) {
    throw new Error(`Chain ID ${chainId}; expected BSC mainnet.`);
  }

  await checkAgentRole();

  console.log('ADGENT_ROLE verified.');
  console.log('Interval:', POLL_INTERVAL_MS, 'ms');

  await runOnce();

  setInterval(() => {
    runOnce().catch((error) => {
      console.error('[CYCLE]', error);
    });
  }, POLL_INTERVAL_MS);
}

main().catch((error) => {
  console.error('Failed to start bot:', error);
  process.exitCode = 1;
});

// Close DB cleanly on exit
process.on('SIGTERM', async () => {
  console.log('[SIGTERM] Closing connections...');
  await closeDB();
  process.exit(0);
});

process.on('SIGINT', async () => {
  console.log('[SIGINT] Closing connections...');
  await closeDB();
  process.exit(0);
});
