// Types for windowsRefusal.mjs.
export const BENCH_REFUSAL: string;
export const SMOKE_REFUSAL: string;
export const DEMO_REFUSAL: string;

export function refuseOnWindows(
  line: string,
  platform?: string,
  io?: { print: (text: string) => void; exit: (code: number) => void },
): boolean;

export function refuseUnlessMacOS(
  line: string,
  platform?: string,
  io?: { print: (text: string) => void; exit: (code: number) => void },
): boolean;
