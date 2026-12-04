import { ethers } from 'ethers';
import { fetchJsonSafe } from '../../utils/fetchJson.ts';
import { getServerArbitrumProvider } from '../utils/providers.ts';
import { calculatePositionMath } from '../../utils/uniswapV3Helpers.ts';
import { PROTOCOL_RESERVE_ADDRESS } from '../../constants/protocolAddresses.ts';
import { MULTICALL3_ABI, MULTICALL3_ADDRESS } from '../../constants/sharedContracts.ts';
import {
  ARBITRUM_USDC,
  ARBITRUM_USDT,
  ARBITRUM_WBTC,
  ERC721_ENUMERABLE_ABI,
  LP_TOKEN_ID_CACHE_TTL_MS,
  NONFUNGIBLE_POSITION_MANAGER,
  POOL_ABI,
  POOL_FEE,
  POSITION_MANAGER_ABI,
  WBTC_USDC_POOL,
  WBTC_USDT_POOL,
} from '../../constants/arbitrumWbtcUsdtLp.ts';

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

type CachedLpTokenId = {
  tokenId: number;
  poolAddress: string;
  expiresAt: number;
};

type MulticallResult = {
  success?: boolean;
  returnData?: string;
};

type LpPoolTarget = {
  address: string;
  pairLabel: 'WBTC/USDC' | 'WBTC/USDT';
  token0: string;
  token1: string;
  token0IsWbtc: boolean;
};

type SelectedLpPosition = {
  tokenId: number;
  position: any;
  pool: LpPoolTarget;
};

let cachedLpTokenId: CachedLpTokenId | null = null;

const POOL_IFACE = new ethers.Interface(POOL_ABI);
const POSITION_MANAGER_IFACE = new ethers.Interface([...ERC721_ENUMERABLE_ABI, ...POSITION_MANAGER_ABI]);
const EXPECTED_POOL_FEE_RAW = BigInt(Math.round(POOL_FEE * 1_000_000));

function makePoolTarget(
  quoteToken: string,
  poolAddress: string,
  pairLabel: LpPoolTarget['pairLabel']
): LpPoolTarget {
  const [token0, token1] = [quoteToken, ARBITRUM_WBTC]
    .map((address) => address.toLowerCase())
    .sort();

  return {
    address: poolAddress,
    pairLabel,
    token0,
    token1,
    token0IsWbtc: token0 === ARBITRUM_WBTC.toLowerCase(),
  };
}

// WBTC/USDC is checked first. WBTC/USDT is used only when USDC has no active position.
const WBTC_USDC_POOL_TARGET = makePoolTarget(ARBITRUM_USDC, WBTC_USDC_POOL, 'WBTC/USDC');
const WBTC_USDT_POOL_TARGET = makePoolTarget(ARBITRUM_USDT, WBTC_USDT_POOL, 'WBTC/USDT');

function getCachedLpTokenId(): CachedLpTokenId | null {
  const now = Date.now();
  return cachedLpTokenId && cachedLpTokenId.expiresAt > now ? cachedLpTokenId : null;
}

function setCachedLpTokenId(value: CachedLpTokenId | null) {
  cachedLpTokenId = value;
}

function rememberPosition(tokenId: number, pool: LpPoolTarget, now: number) {
  setCachedLpTokenId({
    tokenId,
    poolAddress: pool.address,
    expiresAt: now + LP_TOKEN_ID_CACHE_TTL_MS,
  });
}

async function runMulticall(
  provider: ethers.JsonRpcProvider,
  calls: Array<{ target: string; allowFailure: boolean; callData: string }>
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

function positionMatchesPool(position: any, pool: LpPoolTarget) {
  return (
    String(position.token0).toLowerCase() === pool.token0 &&
    String(position.token1).toLowerCase() === pool.token1 &&
    BigInt(position.fee) === EXPECTED_POOL_FEE_RAW &&
    BigInt(position.liquidity) > 0n
  );
}

async function readPosition(provider: ethers.JsonRpcProvider, tokenId: number) {
  const [positionResult] = await runMulticall(provider, [
    {
      target: NONFUNGIBLE_POSITION_MANAGER,
      allowFailure: false,
      callData: POSITION_MANAGER_IFACE.encodeFunctionData('positions', [tokenId]),
    },
  ]);

  return decodeRequiredResult<any>(POSITION_MANAGER_IFACE, 'positions', positionResult);
}

async function findPreferredPosition(
  provider: ethers.JsonRpcProvider,
  now: number
): Promise<SelectedLpPosition | null> {
  const cachedToken = getCachedLpTokenId();
  const cachedPoolIsUsdc =
    cachedToken !== null &&
    cachedToken.poolAddress.toLowerCase() === WBTC_USDC_POOL_TARGET.address.toLowerCase();

  if (cachedToken && cachedPoolIsUsdc) {
    try {
      const cachedPosition = await readPosition(provider, cachedToken.tokenId);
      if (positionMatchesPool(cachedPosition, WBTC_USDC_POOL_TARGET)) {
        return {
          tokenId: cachedToken.tokenId,
          position: cachedPosition,
          pool: WBTC_USDC_POOL_TARGET,
        };
      }
    } catch {
      // The cached id is stale. Fall through and scan the wallet.
    }
    setCachedLpTokenId(null);
  }

  const [balanceResult] = await runMulticall(provider, [
    {
      target: NONFUNGIBLE_POSITION_MANAGER,
      allowFailure: false,
      callData: POSITION_MANAGER_IFACE.encodeFunctionData('balanceOf', [PROTOCOL_RESERVE_ADDRESS]),
    },
  ]);
  const ownerBalance = Number(decodeRequiredResult<bigint>(POSITION_MANAGER_IFACE, 'balanceOf', balanceResult));
  let usdtFallback: SelectedLpPosition | null = null;

  for (let ownerIndex = ownerBalance - 1; ownerIndex >= 0; ownerIndex -= 1) {
    const [tokenIdResult] = await runMulticall(provider, [
      {
        target: NONFUNGIBLE_POSITION_MANAGER,
        allowFailure: false,
        callData: POSITION_MANAGER_IFACE.encodeFunctionData('tokenOfOwnerByIndex', [
          PROTOCOL_RESERVE_ADDRESS,
          ownerIndex,
        ]),
      },
    ]);
    const tokenId = Number(decodeRequiredResult<bigint>(POSITION_MANAGER_IFACE, 'tokenOfOwnerByIndex', tokenIdResult));
    const position = await readPosition(provider, tokenId);

    if (positionMatchesPool(position, WBTC_USDC_POOL_TARGET)) {
      rememberPosition(tokenId, WBTC_USDC_POOL_TARGET, now);
      return {
        tokenId,
        position,
        pool: WBTC_USDC_POOL_TARGET,
      };
    }

    if (!usdtFallback && positionMatchesPool(position, WBTC_USDT_POOL_TARGET)) {
      usdtFallback = {
        tokenId,
        position,
        pool: WBTC_USDT_POOL_TARGET,
      };
    }
  }

  if (usdtFallback) {
    rememberPosition(usdtFallback.tokenId, WBTC_USDT_POOL_TARGET, now);
    return usdtFallback;
  }

  setCachedLpTokenId(null);
  return null;
}

function geckoPoolUrl(poolAddress: string) {
  return `https://api.geckoterminal.com/api/v2/networks/arbitrum/pools/${poolAddress.toLowerCase()}`;
}

export async function loadLpCapital(): Promise<LpCapitalApiResponse> {
  const provider = await getServerArbitrumProvider();
  const now = Date.now();
  const usdcGeckoPromise = fetchJsonSafe<GeckoPoolResponse>(geckoPoolUrl(WBTC_USDC_POOL_TARGET.address), {});
  const selected = await findPreferredPosition(provider, now);

  // No USDC position means the USDT pool is the one we price. Skip that pool entirely when USDC has a position.
  const pool = selected?.pool ?? WBTC_USDT_POOL_TARGET;
  const geckoPool =
    pool.pairLabel === 'WBTC/USDC'
      ? await usdcGeckoPromise
      : await fetchJsonSafe<GeckoPoolResponse>(geckoPoolUrl(pool.address), {});

  const [slot0Result, feeGrowth0Result, feeGrowth1Result] = await runMulticall(provider, [
    {
      target: pool.address,
      allowFailure: false,
      callData: POOL_IFACE.encodeFunctionData('slot0', []),
    },
    {
      target: pool.address,
      allowFailure: false,
      callData: POOL_IFACE.encodeFunctionData('feeGrowthGlobal0X128', []),
    },
    {
      target: pool.address,
      allowFailure: false,
      callData: POOL_IFACE.encodeFunctionData('feeGrowthGlobal1X128', []),
    },
  ]);
  const slot0 = decodeRequiredResult<any>(POOL_IFACE, 'slot0', slot0Result);
  const feeGrowthGlobal0 = decodeRequiredResult<bigint>(POOL_IFACE, 'feeGrowthGlobal0X128', feeGrowth0Result);
  const feeGrowthGlobal1 = decodeRequiredResult<bigint>(POOL_IFACE, 'feeGrowthGlobal1X128', feeGrowth1Result);
  const currentTick = Number(slot0.tick);
  const sqrtPriceX96 = BigInt(slot0.sqrtPriceX96);

  let totalUsd = 0;
  const matchedPositionIds: number[] = [];
  let activeCount = 0;
  const volume24hUsd = Number(geckoPool?.data?.attributes?.volume_usd?.h24 || 0);
  const tvlUsd = Number(geckoPool?.data?.attributes?.reserve_in_usd || 0);

  const apr24hPercentRaw =
    Number.isFinite(volume24hUsd) && Number.isFinite(tvlUsd) && tvlUsd > 0
      ? (volume24hUsd * POOL_FEE / tvlUsd) * 365 * 100
      : null;
  const apr24hPercent = apr24hPercentRaw !== null && Number.isFinite(apr24hPercentRaw) ? apr24hPercentRaw : null;

  if (selected) {
    matchedPositionIds.push(selected.tokenId);
    activeCount = 1;

    const tickLower = Number(selected.position.tickLower);
    const tickUpper = Number(selected.position.tickUpper);
    const liquidity = BigInt(selected.position.liquidity);

    const [lowerTickResult, upperTickResult] = await runMulticall(provider, [
      {
        target: pool.address,
        allowFailure: false,
        callData: POOL_IFACE.encodeFunctionData('ticks', [tickLower]),
      },
      {
        target: pool.address,
        allowFailure: false,
        callData: POOL_IFACE.encodeFunctionData('ticks', [tickUpper]),
      },
    ]);
    const lowerTickData = decodeRequiredResult<any>(POOL_IFACE, 'ticks', lowerTickResult);
    const upperTickData = decodeRequiredResult<any>(POOL_IFACE, 'ticks', upperTickResult);

    const { totalToken0, totalToken1, wbtcPriceInUsdt } = calculatePositionMath({
      currentTick,
      tickLower,
      tickUpper,
      liquidity,
      sqrtPriceX96,
      feeGrowthGlobal0X128: BigInt(feeGrowthGlobal0),
      feeGrowthGlobal1X128: BigInt(feeGrowthGlobal1),
      lowerTickData: {
        feeGrowthOutside0X128: BigInt(lowerTickData.feeGrowthOutside0X128),
        feeGrowthOutside1X128: BigInt(lowerTickData.feeGrowthOutside1X128),
      },
      upperTickData: {
        feeGrowthOutside0X128: BigInt(upperTickData.feeGrowthOutside0X128),
        feeGrowthOutside1X128: BigInt(upperTickData.feeGrowthOutside1X128),
      },
      feeGrowthInside0LastX128: BigInt(selected.position.feeGrowthInside0LastX128),
      feeGrowthInside1LastX128: BigInt(selected.position.feeGrowthInside1LastX128),
      tokensOwed0: BigInt(selected.position.tokensOwed0),
      tokensOwed1: BigInt(selected.position.tokensOwed1),
      token0IsWbtc: pool.token0IsWbtc,
    });

    const wbtcAmount = Number(ethers.formatUnits(pool.token0IsWbtc ? totalToken0 : totalToken1, 8));
    const stableAmount = Number(ethers.formatUnits(pool.token0IsWbtc ? totalToken1 : totalToken0, 6));
    const usdValue = stableAmount + wbtcAmount * wbtcPriceInUsdt;
    if (Number.isFinite(usdValue)) {
      totalUsd = usdValue;
    }
  }

  return {
    usdValueNumber: Number.isFinite(totalUsd) ? totalUsd : 0,
    usdValue: (Number.isFinite(totalUsd) ? totalUsd : 0).toLocaleString('en-US', {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 2,
    }),
    pairLabel: pool.pairLabel,
    apr24hPercent,
    apr24hLabel:
      apr24hPercent !== null
        ? `${apr24hPercent.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`
        : null,
    positionIds: matchedPositionIds,
    activePositionsCount: activeCount,
  };
}
