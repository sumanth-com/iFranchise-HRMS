"use client";

import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { ErrorState } from "@/components/common/error-state";
import { LoadingSpinner } from "@/components/common/loading-spinner";
import {
  PAGE_LOAD_ERROR_DESCRIPTION,
  PAGE_LOAD_ERROR_TITLE,
  SECTION_LOAD_RETRY_LABEL,
} from "@/lib/errors/employee-facing";
import {
  isRecoverableRouteError,
  recoverFromChunkLoadError,
} from "@/lib/next/chunk-load-recovery";

type AppRouteErrorProps = {
  error: Error & { digest?: string };
  reset: () => void;
};

function isAuthServiceUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  const message =
    "message" in error && typeof error.message === "string" ? error.message : "";
  return (
    name === "AuthServiceUnavailableError" || message === "AUTH_SERVICE_UNAVAILABLE"
  );
}

export function AppRouteError({ error, reset }: AppRouteErrorProps) {
  const pathname = usePathname();
  const previousPathname = useRef(pathname);
  const authRetryCount = useRef(0);
  const routeRetryCount = useRef(0);
  const isAuthUnavailable = isAuthServiceUnavailableError(error);
  const isRecoverable = isRecoverableRouteError(error);
  const [reloadExhausted, setReloadExhausted] = useState(false);
  const [authRetrying, setAuthRetrying] = useState(isAuthUnavailable);
  const [routeRetrying, setRouteRetrying] = useState(false);

  useEffect(() => {
    // Always log the real exception — recovery must not hide the cause.
    console.error("[route-error]", {
      name: error.name,
      message: error.message,
      digest: error.digest,
      pathname,
      recoverable: isRecoverable,
      authUnavailable: isAuthUnavailable,
      stack: error.stack,
    });

    if (previousPathname.current !== pathname) {
      previousPathname.current = pathname;
      authRetryCount.current = 0;
      routeRetryCount.current = 0;
      setReloadExhausted(false);
      setAuthRetrying(false);
      setRouteRetrying(false);
      reset();
      return;
    }

    if (isAuthUnavailable && authRetryCount.current < 2) {
      authRetryCount.current += 1;
      setAuthRetrying(true);
      const timer = window.setTimeout(() => {
        reset();
      }, 1200 * authRetryCount.current);
      return () => window.clearTimeout(timer);
    }

    if (isAuthUnavailable) {
      setAuthRetrying(false);
    }

    if (isRecoverable) {
      const recovered = recoverFromChunkLoadError({ cause: error });
      if (!recovered) setReloadExhausted(true);
      return;
    }

    // Route render failures are read-only. Give transient database/network
    // failures two bounded chances to recover before showing the page fallback.
    if (!isAuthUnavailable && routeRetryCount.current < 2) {
      routeRetryCount.current += 1;
      setRouteRetrying(true);
      const timer = window.setTimeout(() => reset(), 900 * routeRetryCount.current);
      return () => window.clearTimeout(timer);
    }

    setRouteRetrying(false);
  }, [error, isAuthUnavailable, isRecoverable, pathname, reset]);

  if ((isRecoverable && !reloadExhausted) || authRetrying || routeRetrying) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center gap-3 p-6 text-center">
        <LoadingSpinner />
        <p className="text-sm text-muted-foreground">
          {authRetrying
            ? "Reconnecting to authentication…"
            : routeRetrying
              ? "Reconnecting to load the latest page…"
              : "Loading the latest page…"}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-[50vh] items-center justify-center p-6">
      <ErrorState
        variant="muted"
        title={isAuthUnavailable ? "Temporarily unavailable" : PAGE_LOAD_ERROR_TITLE}
        description={
          isAuthUnavailable
            ? "We couldn't verify your session with the auth service. Your login was not cleared — please try again."
            : PAGE_LOAD_ERROR_DESCRIPTION
        }
        onRetry={() => {
          if (isRecoverable) {
            recoverFromChunkLoadError({ force: true, cause: error });
            return;
          }
          authRetryCount.current = 0;
          setAuthRetrying(false);
          reset();
        }}
        retryLabel={SECTION_LOAD_RETRY_LABEL}
      />
    </div>
  );
}
