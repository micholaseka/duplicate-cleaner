import type { DuplicateCleanerApi } from '../preload';

declare global {
  interface Window {
    api: DuplicateCleanerApi;
  }
}

export {};
