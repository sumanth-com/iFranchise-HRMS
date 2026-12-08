"use client";

import { useRouter } from "next/navigation";
import { useEffect, useTransition, useState } from "react";

import { ErrorState } from "@/components/common/error-state";
import { LoadingSpinner } from "@/components/common/loading-spinner";
import {
  PAGE_LOAD_ERROR_DESCRIPTION,
  PAGE_LOAD_ERROR_TITLE,
  SECTION_LOAD_ERROR_DESCRIPTION,
  SECTION_LOAD_ERROR_TITLE,
  SECTION_LOAD_RETRY_LABEL,
} from "@/lib/errors/employee-facing";

type SoftLoadErrorProps = {
  /** Prefer page-level wording when the whole module failed to load. */
  variant?: "section" | "page";
  className?: string;
};

/**
 * In-shell recovery UI for soft-failed page/module loaders.
 * Retries via router.refresh() without remounting the portal chrome.
 */
export function SoftLoadError({
  variant = "section",
  className,
}: SoftLoadErrorProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [autoRetryCount, setAutoRetryCount] = useState(0);
  const [autoRetrying, setAutoRetrying] = useState(false);

  useEffect(() => {
    if (variant !== "page") return;
    if (autoRetryCount >= 2) {
      setAutoRetrying(false);
      return;
    }

    setAutoRetrying(true);
    const timer = window.setTimeout(() => {
      setAutoRetryCount((count) => count + 1);
      startTransition(() => router.refresh());
    }, 900 * (autoRetryCount + 1));

    return () => window.clearTimeout(timer);
  }, [autoRetryCount, router, startTransition, variant]);

  if (variant === "page" && (autoRetrying || isPending)) {
    return (
      <div className={className ?? "flex min-h-[40vh] flex-1 flex-col items-center justify-center gap-3 p-6"}>
        <LoadingSpinner />
        <p className="text-sm text-muted-foreground">Reconnecting to load the latest page…</p>
      </div>
    );
  }

  return (
    <div className={className ?? "flex min-h-[40vh] flex-1 items-center justify-center p-6"}>
      <ErrorState
        title={variant === "page" ? PAGE_LOAD_ERROR_TITLE : SECTION_LOAD_ERROR_TITLE}
        description={
          variant === "page" ? PAGE_LOAD_ERROR_DESCRIPTION : SECTION_LOAD_ERROR_DESCRIPTION
        }
        retryLabel={isPending || autoRetrying ? "Reconnecting…" : SECTION_LOAD_RETRY_LABEL}
        onRetry={() => {
          setAutoRetryCount(2);
          setAutoRetrying(true);
          startTransition(() => {
            router.refresh();
          });
        }}
      />
    </div>
  );
}
