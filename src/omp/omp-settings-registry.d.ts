/**
 * The part of omp's settings registry the extension reads (omp://extensions.md
 * "Runtime setting overrides"). omp serves it as a virtual module at runtime;
 * it has no package on disk, so its type is declared here.
 */
declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  export function lookup(id: string): { get(scope: unknown): unknown } | undefined;
}
