"use client";

/**
 * Do not expose a previous documents payload while the fresh authenticated
 * request is resolving. Document metadata and records can change externally.
 */
export function DocumentsExplorerSoftFallback() {
  return (
    <div
      className="flex min-h-[12rem] items-center justify-center rounded-2xl border border-dashed bg-muted/20 text-sm text-muted-foreground"
      aria-busy
    >
      Loading documents…
    </div>
  );
}
