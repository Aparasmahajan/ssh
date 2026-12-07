import { create } from "zustand";

/**
 * Find-in-page state (components/FindBar.tsx). A store rather than component
 * state so the command palette and the key handler open the same bar, and so
 * the query survives closing and reopening, as in a browser.
 */
interface FindState {
  open: boolean;
  query: string;
  matchCase: boolean;
  /** Bumped on every request to show the bar, so an already-open bar
   *  refocuses and selects its text. */
  focusSeq: number;
  show: (prefill?: string) => void;
  hide: () => void;
  setQuery: (q: string) => void;
  toggleCase: () => void;
}

export const useFind = create<FindState>((set) => ({
  open: false,
  query: "",
  matchCase: false,
  focusSeq: 0,
  show: (prefill) => set((s) => ({ open: true, query: prefill ?? s.query, focusSeq: s.focusSeq + 1 })),
  hide: () => set({ open: false }),
  setQuery: (query) => set({ query }),
  toggleCase: () => set((s) => ({ matchCase: !s.matchCase })),
}));
