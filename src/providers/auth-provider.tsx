"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { HR_PORTAL_HOME } from "@/lib/auth/portal-paths";
import { LOGOUT_BROADCAST_KEY, AUTH_ROUTES, PUBLIC_ROUTES, IDLE_ACTIVITY_COOKIE_REFRESH_MS } from "@/lib/auth/constants";
import { logoutAction } from "@/lib/auth/actions";
import { getAuthErrorMessage } from "@/lib/auth/errors";
import { getSidebarNavigation } from "@/lib/auth/navigation";
import { ceoNavItems } from "@/config/ceo-navigation";
import { accountantNavItems } from "@/config/accountant-navigation";
import { employeeNavItems } from "@/config/employee-navigation";
import { mainNavItems, type NavItem } from "@/config/navigation";
import { managerNavItems } from "@/config/manager-navigation";
import type { NavigationItem } from "@/lib/auth/navigation";
import { ACCOUNTANT_ROUTES } from "@/lib/accountant/constants";
import { CEO_ROUTES } from "@/lib/ceo/constants";
import { EMPLOYEE_ROUTES } from "@/lib/employee/constants";
import { MANAGER_ROUTES } from "@/lib/manager/constants";
import { createClient } from "@/lib/supabase/client";
import { useIdleSession } from "@/hooks/use-idle-session";
import { UnsavedChangesProvider } from "@/providers/unsaved-changes-provider";
import {
  hasAllPermissions,
  hasAnyPermission,
  hasAnyRole,
  hasPermission,
} from "@/lib/permissions/utils";
import type { Role, UserProfile } from "@/types/auth";

type AuthContextValue = {
  profile: UserProfile;
  permissionCodes: string[];
  roles: Role[];
  navigation: NavItem[];
  portalHome: string;
  portalLabel: string;
  isLoading: boolean;
  signOut: () => Promise<void>;
  hasPermission: (permission: string) => boolean;
  hasAnyPermission: (permissions: string[]) => boolean;
  hasAllPermissions: (permissions: string[]) => boolean;
  hasAnyRole: (roleCodes: string[]) => boolean;
  refreshProfile: () => Promise<void>;
  /** Header photo only. Does not replace roles, permissions, or employee fields. */
  applyShellProfileImageUrl: (employeeId: string, imageUrl: string) => void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export type PortalVariant = "hr" | "manager" | "ceo" | "accountant" | "employee";

const PORTAL_CONFIG: Record<
  PortalVariant,
  { navItems: NavigationItem[]; home: string; label: string }
> = {
  hr: {
    navItems: mainNavItems,
    home: HR_PORTAL_HOME,
    label: "HR Portal",
  },
  manager: {
    navItems: managerNavItems,
    home: MANAGER_ROUTES.home,
    label: "Manager Portal",
  },
  ceo: {
    navItems: ceoNavItems,
    home: CEO_ROUTES.home,
    label: "Executive Portal",
  },
  accountant: {
    navItems: accountantNavItems,
    home: ACCOUNTANT_ROUTES.home,
    label: "Accountant Portal",
  },
  employee: {
    navItems: employeeNavItems,
    home: EMPLOYEE_ROUTES.home,
    label: "Employee Portal",
  },
};

type AuthProviderProps = {
  children: ReactNode;
  initialProfile: UserProfile;
  initialActivityCooldownMs?: number;
  portalVariant?: PortalVariant;
  portalHome?: string;
  portalLabel?: string;
};

function IdleSessionManager({ initialCooldownMs }: { initialCooldownMs: number }) {
  useIdleSession(initialCooldownMs);
  return null;
}

export function AuthProvider({
  children,
  initialProfile,
  initialActivityCooldownMs = 0,
  portalVariant = "hr",
  portalHome,
  portalLabel,
}: AuthProviderProps) {
  const portalConfig = PORTAL_CONFIG[portalVariant];
  const resolvedPortalHome = portalHome ?? portalConfig.home;
  const resolvedPortalLabel = portalLabel ?? portalConfig.label;
  const navItems = portalConfig.navItems;
  const router = useRouter();
  const [profile, setProfile] = useState(initialProfile);
  const [isLoading, setIsLoading] = useState(false);
  const supabase = useMemo(() => createClient(), []);

  const permissionCodes = profile.permissionCodes;
  const roles = profile.roles;

  const navigation = useMemo(
    () => getSidebarNavigation(navItems, permissionCodes, roles),
    [navItems, permissionCodes, roles],
  );

  const performSignOut = useCallback(
    async (broadcast = true) => {
      setIsLoading(true);
      try {
        if (broadcast) {
          localStorage.setItem(LOGOUT_BROADCAST_KEY, Date.now().toString());
        }
        await logoutAction();
      } catch (error) {
        const digest =
          typeof error === "object" && error !== null && "digest" in error
            ? String((error as { digest?: string }).digest ?? "")
            : "";
        if (digest.startsWith("NEXT_REDIRECT")) {
          return;
        }
        toast.error(getAuthErrorMessage("SERVER_ERROR"));
      } finally {
        setIsLoading(false);
      }
    },
    [],
  );

  const signOut = useCallback(async () => {
    await performSignOut(true);
  }, [performSignOut]);

  const applyShellProfileImageUrl = useCallback((employeeId: string, imageUrl: string) => {
    const nextUrl = imageUrl.trim();
    if (!employeeId || !nextUrl) return;
    setProfile((current) => {
      if (current.employee.id !== employeeId) return current;
      if (!current.employee.profileImageStoragePath) return current;
      if (current.employee.profileImageUrl === nextUrl) return current;
      return {
        ...current,
        employee: {
          ...current.employee,
          profileImageUrl: nextUrl,
        },
      };
    });
  }, []);

  const refreshProfile = useCallback(async () => {
    try {
      const { refreshSessionPermissionsAction } = await import(
        "@/lib/auth/actions"
      );
      const result = await refreshSessionPermissionsAction();
      // Only remount RSC when portal.*.access actually changed — rewriting the
      // cookie alone must not force a full layout/profile waterfall.
      if (result.success && result.changed) {
        router.refresh();
      }
    } catch (error) {
      console.error("[auth] permission sync failed", error);
    }
  }, [router]);

  // Re-resolve portal.*.access after role grants. Avoid window `focus` (fires often)
  // and avoid a post-mount sync — layout already resolved permissions. Visibility
  // checks are throttled to the idle-cookie window so soft-nav cache stays warm.
  const lastPermissionSyncAt = useRef(0);
  useEffect(() => {
    const syncIfStale = () => {
      const now = Date.now();
      if (now - lastPermissionSyncAt.current < IDLE_ACTIVITY_COOKIE_REFRESH_MS) return;
      lastPermissionSyncAt.current = now;
      void refreshProfile();
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") syncIfStale();
    };

    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshProfile]);

  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      const pathname = window.location.pathname;
      const isPublicAuthRoute = PUBLIC_ROUTES.some(
        (route) => pathname === route || pathname.startsWith(`${route}/`),
      );

      if (
        event === "SIGNED_OUT" &&
        pathname !== AUTH_ROUTES.login &&
        !isPublicAuthRoute
      ) {
        // A definitive SIGNED_OUT can also follow a revoked/expired refresh token.
        // Do not leave the user on a portal shell that can no longer load protected data.
        const broadcastAt = Number(localStorage.getItem(LOGOUT_BROADCAST_KEY));
        const isRecentExplicitLogout =
          Number.isFinite(broadcastAt) &&
          broadcastAt > 0 &&
          Date.now() - broadcastAt < 30_000;
        router.replace(
          isRecentExplicitLogout
            ? `${AUTH_ROUTES.login}?signedOut=1`
            : `${AUTH_ROUTES.login}?sessionExpired=1`,
        );
        router.refresh();
        return;
      }

      // Same-origin cookies are shared across tabs. If another tab signs in as a
      // different user, hard-reload so header/profile/data never mix identities.
      if (event === "SIGNED_IN" || event === "USER_UPDATED") {
        const nextUserId = session?.user?.id;
        if (nextUserId && nextUserId !== profile.userId) {
          toast.message("Session updated", {
            description: "Another sign-in replaced this browser session. Reloading…",
          });
          window.location.assign(resolvedPortalHome);
          return;
        }
        // Same user: Supabase can emit SIGNED_IN on session restore / multi-tab.
        // Skip full RSC remount — TOKEN_REFRESHED already no-ops for the same reason.
        if (event === "USER_UPDATED") {
          router.refresh();
        }
        return;
      }

      if (event === "TOKEN_REFRESHED") {
        // Supabase already refreshed the client session. Avoid a full RSC shell
        // remount on every token rotation — that re-runs layout profile + middleware.
        return;
      }
    });

    return () => subscription.unsubscribe();
  }, [profile.userId, resolvedPortalHome, router, supabase.auth]);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key === LOGOUT_BROADCAST_KEY && event.newValue) {
        void performSignOut(false);
      }
    };

    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [performSignOut]);

  useEffect(() => {
    setProfile((current) => {
      if (
        current.userId === initialProfile.userId &&
        current.employee.id === initialProfile.employee.id &&
        current.permissionCodes.length === initialProfile.permissionCodes.length &&
        current.permissionCodes.every(
          (code, index) => code === initialProfile.permissionCodes[index],
        )
      ) {
        return current;
      }
      return initialProfile;
    });
  }, [initialProfile]);

  const value = useMemo<AuthContextValue>(
    () => ({
      profile,
      permissionCodes,
      roles,
      navigation,
      portalHome: resolvedPortalHome,
      portalLabel: resolvedPortalLabel,
      isLoading,
      signOut,
      refreshProfile,
      applyShellProfileImageUrl,
      hasPermission: (permission: string) =>
        hasPermission(permissionCodes, permission),
      hasAnyPermission: (permissions: string[]) =>
        hasAnyPermission(permissionCodes, permissions),
      hasAllPermissions: (permissions: string[]) =>
        hasAllPermissions(permissionCodes, permissions),
      hasAnyRole: (roleCodes: string[]) => hasAnyRole(roles, roleCodes),
    }),
    [
      profile,
      permissionCodes,
      roles,
      navigation,
      resolvedPortalHome,
      resolvedPortalLabel,
      isLoading,
      signOut,
      refreshProfile,
      applyShellProfileImageUrl,
    ],
  );

  return (
    <AuthContext.Provider value={value}>
      <IdleSessionManager initialCooldownMs={initialActivityCooldownMs} />
      <UnsavedChangesProvider>{children}</UnsavedChangesProvider>
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);

  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }

  return context;
}
