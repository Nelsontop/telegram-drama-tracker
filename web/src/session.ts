import { createContext, useContext } from 'react';
import type { AdminDTO } from './types.ts';

export interface SessionValue {
  admin: AdminDTO;
  logout: () => Promise<void>;
}

export const SessionContext = createContext<SessionValue | null>(null);

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside the authenticated app shell');
  return value;
}
