import { createContext, useContext, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './api';

export interface Me {
  user: { id: string; name: string; locale: string };
  org: { id: string; name: string; type: 'SHIPPER' | 'CARRIER' | 'BROKER' | 'PARTNER' | 'PLATFORM' };
  role: string;
  driverId: string | null;
  permissions: string[];
  isPlatform: boolean;
  orgDetail?: { kyc_status: string; trust_score: number; settings: Record<string, unknown>; place_code: string | null; city: string | null; gstin: string | null };
  memberships: Array<{ org_id: string; org_name: string; org_type: string; role: string }>;
}

interface AuthState {
  me: Me | null;
  loading: boolean;
  can: (perm: string) => boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthState>({ me: null, loading: true, can: () => false, refresh: async () => undefined, logout: async () => undefined });

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.get<Me>('/api/v1/auth/me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
    retry: false,
  });
  const me = q.data ?? null;
  const value: AuthState = {
    me,
    loading: q.isLoading,
    can: (p) => !!me?.permissions.includes(p),
    refresh: async () => {
      await qc.invalidateQueries();
    },
    logout: async () => {
      await api.post('/api/v1/auth/logout').catch(() => undefined);
      qc.clear();
      window.location.href = '/login';
    },
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);

export function homeFor(me: Me | null): string {
  if (!me) return '/login';
  if (me.role === 'DRIVER') return '/driver';
  switch (me.org.type) {
    case 'PLATFORM':
      return '/app/ops';
    case 'CARRIER':
      return '/app/carrier';
    case 'PARTNER':
      return '/app/partner';
    default:
      return '/app/shipper';
  }
}
