// Types for src/ui/public/app.js, which is served to the browser as-is (no build step) and imported by the tests.
export interface MaskedLike {
  state: string;
  length?: number;
  lengthRange?: string;
  last4?: string;
  full?: string;
}
export const COPY: Readonly<Record<string, string | Readonly<Record<string, string>>>>;
export function heading(n: number): string;
export function saveButton(n: number): string;
export function maskedText(m: MaskedLike): string;
export function valueProblem(v: string, key?: string): string | null;
export const MAX_BODY_BYTES: number;
export const GATE_ERRORS: readonly string[];
export function pageText(error: unknown): string;
export function diffLines(change: unknown, entry?: unknown): string[];
export interface AppEnv {
  document: unknown;
  window: unknown;
  location: { search: string };
  history: { replaceState(state: unknown, title: string, url: string): void };
  fetch: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  setTimeout: (fn: () => void, ms: number) => number;
  clearTimeout: (id: number) => void;
}
export function createApp(env: AppEnv): { start(): Promise<void>; saveAll(): Promise<void> };
