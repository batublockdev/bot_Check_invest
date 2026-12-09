import { createPublicClient, http } from 'viem';
import { bsc } from 'viem/chains';

const pc = createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com') });
const CONTRACTS = [
  '0x0e6bfC5F5bE3c13e85804E80B9794D44ec2f27f7'.toLowerCase(),
  '0x1AAC5985D7eB3D154baC17553e366ECc2B1d66c3'.toLowerCase(),
];
const BOT = '0xf43ea1700e117e9c456690514db9c5b1405ec5e5';

const latest = await pc.getBlockNumber();
console.log('latest block', latest);

// 1) Eventos emitidos POR los contratos (últimos ~30000 bloques ≈ 1 día)
const found = [];
for (let b = latest - 30000n; b < latest && found.length < 20; b += 2000n) {
  const to = b + 1999n > latest ? 'latest' : b + 1999n;
  const logs = await pc.getLogs({ address: CONTRACTS, fromBlock: b, toBlock: to }).catch(() => []);
  for (const l of logs) {
    if (!found.find((f) => f.tx === l.transactionHash)) {
      found.push({ block: l.blockNumber, topic: l.topics[0].slice(0, 14), tx: l.transactionHash });
    }
  }
}
console.log('eventos emitidos por los contratos:', found.length);
for (const f of found) console.log(' block', f.block, 'topic', f.topic, f.tx);

// 2) TXs del BOT: escanear txs entrantes? no hay API sin key. Alternativa:
//    buscar eventos Transfer/Swap donde sender==BOT en chunks — muy caro.
//    Mejor: los eventos de (1) ya son transacciones confirmadas de invest/sell.

// 3) Para cada tx encontrada, obtener el receipt y decodificar swaps (V3 y V2)
const SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
const poolCache = {};
async function poolInfo(addr) {
  if (poolCache[addr]) return poolCache[addr];
  const abi = [
    { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  ];
  const symAbi = [{ name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] }];
  try {
    const [t0, t1, fee] = await Promise.all([
      pc.readContract({ address: addr, abi, functionName: 'token0' }),
      pc.readContract({ address: addr, abi, functionName: 'token1' }),
      pc.readContract({ address: addr, abi, functionName: 'fee' }),
    ]);
    const s0 = await pc.readContract({ address: t0, abi: symAbi, functionName: 'symbol' }).catch(() => t0.slice(0, 8));
    const s1 = await pc.readContract({ address: t1, abi: symAbi, functionName: 'symbol' }).catch(() => t1.slice(0, 8));
    poolCache[addr] = `${s0}/${s1} fee=${Number(fee)}`;
  } catch {
    try {
      const abiV2 = [
        { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
        { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
      ];
      const [t0, t1] = await Promise.all([
        pc.readContract({ address: addr, abi: abiV2, functionName: 'token0' }),
        pc.readContract({ address: addr, abi: abiV2, functionName: 'token1' }),
      ]);
      const s0 = await pc.readContract({ address: t0, abi: symAbi, functionName: 'symbol' }).catch(() => '?');
      const s1 = await pc.readContract({ address: t1, abi: symAbi, functionName: 'symbol' }).catch(() => '?');
      poolCache[addr] = `${s0}/${s1} (V2)`;
    } catch { poolCache[addr] = 'desconocida'; }
  }
  return poolCache[addr];
}

for (const f of found) {
  const receipt = await pc.getTransactionReceipt({ hash: f.tx }).catch(() => null);
  if (!receipt) continue;
  console.log(`\nTX ${f.tx} block ${f.block} status=${receipt.status}`);
  const swaps = receipt.logs.filter((l) => l.topics[0] === SWAP_V3 || l.topics[0] === SWAP_V2);
  for (const s of swaps) {
    const isV3 = s.topics[0] === SWAP_V3;
    const info = await poolInfo(s.address);
    // filtrar solo swaps involucrando nuestros contratos
    const sender = isV3 ? '0x' + s.topics[1].slice(26) : null;
    const recipient = isV3 ? '0x' + s.topics[2].slice(26) : (s.topics[2] ? '0x' + s.topics[2].slice(26) : null);
    const related = [sender, recipient].some((x) => x && (CONTRACTS.includes(x.toLowerCase()) || x.toLowerCase() === BOT));
    console.log(`  ${isV3 ? 'V3' : 'V2'} pool ${s.address.slice(0, 10)}.. ${info} ${related ? '<< NUESTRO' : ''}`);
  }
  if (!swaps.length) console.log('  (sin eventos Swap V2/V3 en el receipt)');
}
