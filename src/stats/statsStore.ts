import { create } from "zustand";

/** How many label and sender rows the last answer had, so placeholders draw as many. */
export interface StatsShape {
  labels: number;
  senders: number;
}

interface StatsState {
  open: boolean;
  /** Kept across openings, so even the first frame of a reopened window has the right rows. */
  shape: StatsShape | null;
  openStats(): void;
  close(): void;
}

export const useStatsStore = create<StatsState>((set) => ({
  open: false,
  shape: null,
  openStats: () => set({ open: true }),
  close: () => set({ open: false }),
}));
