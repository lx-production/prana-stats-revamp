import { ethers } from 'ethers';
import { ARBITRUM_WBTC, ERC721_ENUMERABLE_ABI, NONFUNGIBLE_POSITION_MANAGER, POOL_ABI, POOL_FEE, POSITION_MANAGER_ABI, STABLECOIN_DECIMALS, WBTC_LP_POOLS } from '../../constants/arbitrumWbtcLp.ts';
import { SERVER_CACHE_TTL_MS } from '../../constants/cachePolicy.ts';
import { PROTOCOL_RESERVE_ADDRESS } from '../../constants/protocolAddresses.ts';
import { MULTICALL3_ABI, MULTICALL3_ADDRESS, WBTC_DECIMALS } from '../../constants/sharedContracts.ts';
import { fetchJsonSafe } from '../../utils/fetchJson.ts';
import { formatUsd } from '../../utils/formatters.ts';
import { calculatePositionMath, type TickFeeGrowth } from '../../utils/uniswapV3Helpers.ts';
import { getServerArbitrumProvider } from '../utils/providers.ts';

import type { LpCapitalApiResponse } from '../../types/api.types.ts';

interface GeckoPoolResponse {
  data?: {
    attributes?: {
      reserve_in_usd?: string;
      volume_usd?: {
        h24?: string;
      };
    };
  };
}

type MulticallResult = {
  success: boolean;
  returnData: string;
};

type LpPool = {
  address: string;
  pairLabel: LpCapitalApiResponse['pairLabel'];
  token0: string;
  token1: string;
  token0IsWbtc: boolean;
};

type LpPosition = {
  token0: string;
  token1: string;
  fee: bigint;
  tickLower: bigint;
  tickUpper: bigint;
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
};

type SelectedLpPosition = {
  tokenId: bigint;
  position: LpPosition;
  pool: LpPool;
};

const [preferredPool, fallbackPool] = WBTC_LP_POOLS.map(({ address, pairLabel, quoteToken }): LpPool => {
  const [token0, token1] = [ARBITRUM_WBTC, quoteToken.toLowerCase()].sort();
  return { address, pairLabel, token0, token1, token0IsWbtc: token0 === ARBITRUM_WBTC };
});

const POOL_IFACE = new ethers.Interface(POOL_ABI);
const POSITION_MANAGER_IFACE = new ethers.Interface([...ERC721_ENUMERABLE_ABI, ...POSITION_MANAGER_ABI]);
const RESERVE_OWNER = PROTOCOL_RESERVE_ADDRESS.toLowerCase();

let cachedPreferredToken: { tokenId: bigint; expiresAt: number } | null = null;

async function runMulticall(
  provider: ethers.JsonRpcProvider,
  calls: Array<{ target: string; allowFailure: boolean; callData: string }>,
): Promise<MulticallResult[]> {
  const multicall = new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, provider);
  return (await multicall.aggregate3.staticCall(calls)) as MulticallResult[];
}

function decodeRequiredResult<T>(iface: ethers.Interface, method: string, result: MulticallResult): T {
  if (!result?.success || typeof result.returnData !== 'string') {
    throw new Error(`Multicall failed for ${method}`);
  }

  const decoded = iface.decodeFunctionResult(method, result.returnData);
  return (decoded.length === 1 ? decoded[0] : decoded) as T;
}

function positionManagerCall(method: string, args: (string | bigint)[], allowFailure = false) {
  return {
    target: NONFUNGIBLE_POSITION_MANAGER,
    allowFailure,
    callData: POSITION_MANAGER_IFACE.encodeFunctionData(method, args),
  };
}

function positionMatchesPool(position: LpPosition, pool: LpPool) {
  return (
    position.token0.toLowerCase() === pool.token0 &&
    position.token1.toLowerCase() === pool.token1 &&
    position.fee === POOL_FEE &&
    position.liquidity > 0n
  );
}

async function findPreferredPosition(provider: ethers.JsonRpcProvider): Promise<SelectedLpPosition | null> {
  const cached = cachedPreferredToken;
  if (cached && cached.expiresAt > Date.now()) {
    try {
      const [ownerResult, positionResult] = await runMulticall(provider, [
        positionManagerCall('ownerOf', [cached.tokenId], true),
        positionManagerCall('positions', [cached.tokenId], true),
      ]);
      const owner = decodeRequiredResult<string>(POSITION_MANAGER_IFACE, 'ownerOf', ownerResult);
      const position = decodeRequiredResult<LpPosition>(POSITION_MANAGER_IFACE, 'positions', positionResult);
      if (owner.toLowerCase() === RESERVE_OWNER && positionMatchesPool(position, preferredPool)) {
        return { tokenId: cached.tokenId, position, pool: preferredPool };
      }
    } catch {
      // A burned or unreadable cached NFT can be recovered by rescanning the wallet.
    }
  }
  cachedPreferredToken = null;

  const [balanceResult] = await runMulticall(provider, [
    positionManagerCall('balanceOf', [PROTOCOL_RESERVE_ADDRESS]),
  ]);
  const ownerBalance = decodeRequiredResult<bigint>(POSITION_MANAGER_IFACE, 'balanceOf', balanceResult);
  let fallback: SelectedLpPosition | null = null;

  // Keep the first match in reverse owner-index order while looking for USDC.
  for (let ownerIndex = ownerBalance - 1n; ownerIndex >= 0n; ownerIndex -= 1n) {
    const [tokenIdResult] = await runMulticall(provider, [
      positionManagerCall('tokenOfOwnerByIndex', [PROTOCOL_RESERVE_ADDRESS, ownerIndex]),
    ]);
    const tokenId = decodeRequiredResult<bigint>(POSITION_MANAGER_IFACE, 'tokenOfOwnerByIndex', tokenIdResult);
    const [positionResult] = await runMulticall(provider, [positionManagerCall('positions', [tokenId])]);
    const position = decodeRequiredResult<LpPosition>(POSITION_MANAGER_IFACE, 'positions', positionResult);

    if (positionMatchesPool(position, preferredPool)) {
      cachedPreferredToken = { tokenId, expiresAt: Date.now() + SERVER_CACHE_TTL_MS.lpTokenId };
      return { tokenId, position, pool: preferredPool };
    }
    if (!fallback && positionMatchesPool(position, fallbackPool)) {
      fallback = { tokenId, position, pool: fallbackPool };
    }
  }

  return fallback;
}

async function loadPositionUsdValue(
  provider: ethers.JsonRpcProvider,
  { position, pool }: SelectedLpPosition,
): Promise<number> {
  const { tickLower, tickUpper, liquidity } = position;
  const calls = [
    POOL_IFACE.encodeFunctionData('slot0'),
    POOL_IFACE.encodeFunctionData('feeGrowthGlobal0X128'),
    POOL_IFACE.encodeFunctionData('feeGrowthGlobal1X128'),
    POOL_IFACE.encodeFunctionData('ticks', [tickLower]),
    POOL_IFACE.encodeFunctionData('ticks', [tickUpper]),
  ].map((callData) => ({ target: pool.address, allowFailure: false, callData }));
  const [slot0Result, feeGrowth0Result, feeGrowth1Result, lowerTickResult, upperTickResult] =
    await runMulticall(provider, calls);
  const slot0 = decodeRequiredResult<{ tick: bigint; sqrtPriceX96: bigint }>(POOL_IFACE, 'slot0', slot0Result);
  const currentTick = Number(slot0.tick);

  const { totalToken0, totalToken1 } = calculatePositionMath({
    currentTick,
    tickLower: Number(tickLower),
    tickUpper: Number(tickUpper),
    liquidity,
    sqrtPriceX96: slot0.sqrtPriceX96,
    feeGrowthGlobal0X128: decodeRequiredResult<bigint>(POOL_IFACE, 'feeGrowthGlobal0X128', feeGrowth0Result),
    feeGrowthGlobal1X128: decodeRequiredResult<bigint>(POOL_IFACE, 'feeGrowthGlobal1X128', feeGrowth1Result),
    lowerTickData: decodeRequiredResult<TickFeeGrowth>(POOL_IFACE, 'ticks', lowerTickResult),
    upperTickData: decodeRequiredResult<TickFeeGrowth>(POOL_IFACE, 'ticks', upperTickResult),
    feeGrowthInside0LastX128: position.feeGrowthInside0LastX128,
    feeGrowthInside1LastX128: position.feeGrowthInside1LastX128,
    tokensOwed0: position.tokensOwed0,
    tokensOwed1: position.tokensOwed1,
  });

  const [wbtcRaw, stableRaw] = pool.token0IsWbtc ? [totalToken0, totalToken1] : [totalToken1, totalToken0];
  const wbtcAmount = Number(ethers.formatUnits(wbtcRaw, WBTC_DECIMALS));
  const stableAmount = Number(ethers.formatUnits(stableRaw, STABLECOIN_DECIMALS));
  const rawRatio = 1.0001 ** currentTick;
  const wbtcPriceInStable = (pool.token0IsWbtc ? rawRatio : 1 / rawRatio) * 10 ** (WBTC_DECIMALS - STABLECOIN_DECIMALS);
  const usdValue = stableAmount + wbtcAmount * wbtcPriceInStable;
  return Number.isFinite(usdValue) ? usdValue : 0;
}

async function loadPoolApr(pool: LpPool): Promise<number | null> {
  const url = `https://api.geckoterminal.com/api/v2/networks/arbitrum/pools/${pool.address.toLowerCase()}`;
  const response = await fetchJsonSafe<GeckoPoolResponse>(url, {});
  const volume24hUsd = Number(response?.data?.attributes?.volume_usd?.h24 || 0);
  const tvlUsd = Number(response?.data?.attributes?.reserve_in_usd || 0);

  if (!Number.isFinite(volume24hUsd) || !Number.isFinite(tvlUsd) || tvlUsd <= 0) {
    return null;
  }
  const feeFraction = Number(POOL_FEE) / 1_000_000;
  const apr = (volume24hUsd * feeFraction / tvlUsd) * 365 * 100;
  return Number.isFinite(apr) ? apr : null;
}

export async function loadLpCapital(): Promise<LpCapitalApiResponse> {
  const provider = await getServerArbitrumProvider();
  const selected = await findPreferredPosition(provider);
  const pool = selected?.pool ?? fallbackPool;
  const [usdValueNumber, apr24hPercent] = await Promise.all([
    selected ? loadPositionUsdValue(provider, selected) : 0,
    loadPoolApr(pool),
  ]);
  const positionIds = selected ? [Number(selected.tokenId)] : [];

  return {
    usdValueNumber,
    usdValue: formatUsd(usdValueNumber),
    pairLabel: pool.pairLabel,
    apr24hPercent,
    apr24hLabel: apr24hPercent !== null
      ? `${apr24hPercent.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`
      : null,
    positionIds,
    activePositionsCount: positionIds.length,
  };
}
