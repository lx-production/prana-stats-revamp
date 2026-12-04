import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ethers } from 'ethers';
import {
  ARBITRUM_WBTC,
  ERC721_ENUMERABLE_ABI,
  NONFUNGIBLE_POSITION_MANAGER,
  POOL_ABI,
  POOL_FEE,
  POSITION_MANAGER_ABI,
  WBTC_LP_POOLS,
} from '../../constants/arbitrumWbtcLp.ts';
import { PROTOCOL_RESERVE_ADDRESS } from '../../constants/protocolAddresses.ts';
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from '../../constants/sharedContracts.ts';
import { loadLpCapital } from '../loaders/lpCapital.ts';

const [usdcPool, usdtPool] = WBTC_LP_POOLS;
const multicall = new ethers.Interface(MULTICALL3_ABI);
const manager = new ethers.Interface([...ERC721_ENUMERABLE_ABI, ...POSITION_MANAGER_ABI]);
const pool = new ethers.Interface(POOL_ABI);
const poolResults = {
  slot0: [2n ** 96n, 0, 0, 0, 0, 0, true],
  feeGrowthGlobal0X128: [0n],
  feeGrowthGlobal1X128: [0n],
  ticks: [0n, 0n, 0n, 0n, 0n, 0n, 0, true],
};

test('LP capital prefers owned WBTC/USDC and rescans after its cached NFT is transferred', async (t) => {
  let ownedIds = [1n, 2n, 3n];
  const geckoRequests: string[] = [];
  const poolReads = new Set<string>();
  let walletScans = 0;

  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.ok(url.startsWith('https://api.geckoterminal.com/api/v2/networks/arbitrum/pools/'));
    geckoRequests.push(url.split('/').at(-1)!);
    return Response.json({ data: { attributes: { reserve_in_usd: '100', volume_usd: { h24: '200' } } } });
  });

  t.mock.method(ethers.JsonRpcProvider.prototype, 'call', async ({ to, data }: { to: string; data: string }) => {
    assert.equal(to, MULTICALL3_ADDRESS);
    const [calls] = multicall.decodeFunctionData('aggregate3', data);
    const results = calls.map(({ target, callData }: { target: string; callData: string }) => {
      if (target !== NONFUNGIBLE_POSITION_MANAGER) {
        poolReads.add(target);
        const call = pool.parseTransaction({ data: callData })!;
        assert.ok(call.name in poolResults);
        return [true, pool.encodeFunctionResult(call.fragment, poolResults[call.name as keyof typeof poolResults])];
      }

      const call = manager.parseTransaction({ data: callData })!;
      let result: unknown[];
      switch (call.name) {
        case 'balanceOf':
          assert.equal(call.args[0], PROTOCOL_RESERVE_ADDRESS);
          walletScans += 1;
          result = [ownedIds.length];
          break;
        case 'tokenOfOwnerByIndex':
          assert.equal(call.args[0], PROTOCOL_RESERVE_ADDRESS);
          result = [ownedIds[Number(call.args[1])]];
          break;
        case 'ownerOf':
          result = [ownedIds.includes(call.args[0]) ? PROTOCOL_RESERVE_ADDRESS : MULTICALL3_ADDRESS];
          break;
        case 'positions': {
          const id = call.args[0];
          const { quoteToken } = id === 2n ? usdtPool : usdcPool;
          const liquidity = id === 3n ? 0n : 1n;
          result = [0, ethers.ZeroAddress, ARBITRUM_WBTC, quoteToken, POOL_FEE, -10, 10, liquidity, 0n, 0n, 100_000_000n, 2_000_000n];
          break;
        }
        default:
          assert.fail(`Unexpected position manager call ${call.name}`);
      }
      return [true, manager.encodeFunctionResult(call.fragment, result)];
    });
    return multicall.encodeFunctionResult('aggregate3', [results]);
  });

  async function checkPool(expectedPool: typeof usdcPool | typeof usdtPool, expectedIds: number[]) {
    poolReads.clear();
    geckoRequests.length = 0;
    const result = await loadLpCapital();

    assert.equal(result.pairLabel, expectedPool.pairLabel);
    assert.deepEqual(result.positionIds, expectedIds);
    assert.equal(result.activePositionsCount, expectedIds.length);
    assert.equal(result.usdValueNumber, expectedIds.length ? 102 : 0);
    assert.equal(result.apr24hLabel, '36.5%');
    assert.deepEqual(geckoRequests, [expectedPool.address.toLowerCase()]);
    assert.deepEqual([...poolReads], expectedIds.length ? [expectedPool.address] : []);
  }

  await checkPool(usdcPool, [1]);
  await checkPool(usdcPool, [1]);
  assert.equal(walletScans, 1);

  ownedIds = [2n, 3n];
  await checkPool(usdtPool, [2]);
  assert.equal(walletScans, 2);

  ownedIds = [1n, 2n, 3n];
  await checkPool(usdcPool, [1]);

  ownedIds = [3n];
  await checkPool(usdtPool, []);
});
