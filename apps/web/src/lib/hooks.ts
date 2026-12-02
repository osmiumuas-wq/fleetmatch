import { useLocation } from 'react-router';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useToast } from '../components/ui';

// Portal prefix (/app/shipper, /app/carrier, /app/partner, /app/ops) for building links.
export function useBase() {
  const { pathname } = useLocation();
  return pathname.split('/').slice(0, 3).join('/');
}

// Mutation with toast feedback and cache invalidation.
export function useAction<TArgs, TRes = unknown>(fn: (a: TArgs) => Promise<TRes>, opts: { success?: string | ((r: TRes) => string); invalidate?: QueryKey[]; onSuccess?: (r: TRes) => void } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: fn,
    onSuccess: (r) => {
      if (opts.success) toast.success(typeof opts.success === 'function' ? opts.success(r) : opts.success);
      for (const k of opts.invalidate ?? []) void qc.invalidateQueries({ queryKey: k });
      opts.onSuccess?.(r);
    },
    onError: (e) => toast.error(e),
  });
}
