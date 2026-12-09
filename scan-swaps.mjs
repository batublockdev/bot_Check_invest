import { createPublicClient, http, decodeEventLog } from 'viem';
import { bsc } from 'viem/chains';

const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com') });
import { formatUnits } from 'viem';

const CONTRACTS = {
  '0x0e6BFc5F5bE3c13e85804E80B9794D44ec2f27f7': 'wallet3',
  '0x1AAC5985D7eB3D154baC17553e366ECc2B1d66c3': 'wallet2',
};
const BOT = '0xf43ea1700E117e9c456690514Db9C5b1405EC5E5';

// V3 Swap event topic0
const SWAP_TOPIC = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';

const latest = await pc.getBlockNumber();
const FROM = latest - 45000n; // ~1.5 días atrás

const knownPools = {}; // pool addr -> {token0,token1,fee}

async function poolInfo(addr) {
  if (knownPools[addr]) return knownPools[addr];
  const abi = [
    { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  ];
  try {
    const [t0, t1, fee] = await Promise.all([
      pc.readContract({ address: addr, abi, functionName: 'token0' }),
      pc.readContract({ address: addr, abi, functionName: 'token1' }),
      pc.readContract({ address: addr, abi, functionName: 'fee' }),
    ]);
    const syms = {};
    const symAbi = [{ name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }];
    for (const t of [t0, t1]) {
      syms[t] = await pc.readContract({ address: t, abi: symAbi, functionName: 'symbol' }).catch(() => t.slice(0, 8));
    }
    knownPools[addr] = { t0: syms[t0], t1: syms[t1], fee: Number(fee) };
  } catch (e) {
    knownPools[addr] = { t0: '?', t1: '?', fee: -1 };
  }
  return knownPools[addr];
}

for (const [C, label] of Object.entries(CONTRACTS)) {
  console.log(`=== ${label} ${C} ===`);
  const logs = await pc.getLogs({ address: C, fromBlock: FROM, toBlock: 'latest' }).catch((e) => {
    console.log('getLogs (por contrato) err:', e.message?.slice(0, 80)); return null;
  });
  if (logs === null) {
    // fallback: logs por bloques del bot? try logs on whole chain filtered by topic from pools is heavy; instead scan bot txs via pool events sent TO contract
  }
  if (logs) {
    console.log('eventos del contrato:', logs.length);
    for (const l of logs.slice(-20)) console.log('block', l.blockNumber, 'topic0', l.topics[0].slice(0, 14));
    continue;
  }
}

// Fallback robusto: escanear logs de Swap en bloques recientes para encontrar pools que interactuaron con nuestros contratos (sender/recipient)
console.log('\n=== Escaneo Swap V3 pools (últimos ~45000 bloques) ===');
let step = 5000n;
const found = [];
for (let b = FROM; b < latest; b += step) {
  const to = b + step - 1n > latest ? 'latest' : b + step - 1n;
  const logs = await pc.getLogs({ fromBlock: b, toBlock: to, topics: [SWAP_TOPIC] }).catch(() => []);
  for (const l of logs) {
    // filtrar: sender o recipient == contrato
    if (l.topics.length < 3) continue;
    const sender = '0x' + l.topics[1].slice(26);
    const recipient = '0x' + l.topics[2].slice(26);
    const hits = [sender, recipient].filter((x) => CONTRACTS[x.toLowerCase()]);
    if (hits.length) {
      const info = await poolInfo(l.address);
      found.push({ block: l.blockNumber, pool: l.address, ...info, contract: CONTRACTS[sender.toLowerCase() === C ? 0 : 0] ?? '', tx: l.transactionHash });
      if (found.length > 15) break;
    }
  }
  if (found.length > 15) break;
}
for (const f of found) {
  console.log(`block ${f.block} | pool ${f.pool.slice(0, 10)}.. ${f.t0}/${f.t1} fee=${f.fee} | tx ${f.tx.slice(0, 18)}..`);
}
if (!found.length) console.log('Sin swaps V3 de nuestros contratos en el rango (puede ser V2/V4 o rango corto).');
