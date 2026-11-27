import { useCallback, useMemo, useState } from 'react';

export interface Selection {
  selected: Set<string>;
  toggle: (name: string) => void;
  /** Replaces the selection with exactly these names. */
  setMany: (names: string[]) => void;
  clear: () => void;
}

export function useSelection(): Selection {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((name: string) => setSelected((s) => {
    const n = new Set(s);
    if (n.has(name)) n.delete(name); else n.add(name);
    return n;
  }), []);
  const setMany = useCallback((names: string[]) => setSelected(new Set(names)), []);
  const clear = useCallback(() => setSelected(new Set()), []);
  return useMemo(() => ({ selected, toggle, setMany, clear }), [selected, toggle, setMany, clear]);
}
