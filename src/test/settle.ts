import { act } from "@testing-library/react";

const wait = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

/** Let what is already due run: answered commands, and the updates they make. */
export const flush = () => wait(0);

/** Flush a few times over, for answers that start further reads. */
export const settle = async () => {
  for (let i = 0; i < 5; i++) await flush();
};

/** The due tasks are read once the window is idle (`whenIdle` with a 100 ms fallback delay). */
export const idle = () => wait(150);
