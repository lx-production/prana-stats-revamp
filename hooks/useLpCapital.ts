import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchJson } from '../utils/fetchJson';
import type { LpCapitalData } from '../types/capital.types';
import type { LpCapitalApiResponse } from '../types/api.types';

const initialState: LpCapitalData = {
  usdValueNumber: 0,
  usdValue: '$0.00',
  pairLabel: 'WBTC/USDC',
  apr24hPercent: null,
  apr24hLabel: null,
  positionIds: [],
  activePositionsCount: 0,
  isLoading: true,
  error: null,
};

export const useLpCapital = (): LpCapitalData => {
  const [state, setState] = useState<LpCapitalData>(initialState);

  const fetchLpValue = useCallback(async () => {
    setState((prev) => ({ ...prev, isLoading: true, error: null }));

    try {
      const data = await fetchJson<LpCapitalApiResponse>('/api/lp-capital');
      setState({
        ...data,
        // Older browser-cached responses contain only WBTC/USDT data.
        pairLabel: data.pairLabel ?? 'WBTC/USDT',
        isLoading: false,
        error: null,
      });
    } catch (error: unknown) {
      const message =
        error instanceof Error && error.message.trim().length > 0
          ? error.message
          : 'Failed to fetch LP value';

      setState({
        ...initialState,
        isLoading: false,
        error: message,
      });
    }
  }, []);

  useEffect(() => {
    fetchLpValue();
  }, [fetchLpValue]);

  return useMemo(() => state, [state]);
};
