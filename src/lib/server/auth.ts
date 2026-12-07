import { requireEnv } from "$lib/server/env";
import { isExpectedAuthError, isTransientAuthError } from "$lib/server/auth-handle";
import {
  AuthKitCore,
  AuthService,
  CookieSessionStorage,
  OAuthStateMismatchError,
  PKCECookieMissingError,
  configure,
  getConfigurationProvider,
  getWorkOS,
  sessionEncryption,
  type AuthKitConfig,
  type AuthResult,
  type CustomClaims,
  type SessionEncryption,
  type WorkOS,
} from "@workos/authkit-session";

class SvelteKitCookieStorage extends CookieSessionStorage<Request, Response> {
  // eslint-disable-next-line @typescript-eslint/require-await -- interface requires Promise return; body is sync
  async getCookie(request: Request, name: string): Promise<string | null> {
    const header = request.headers.get("cookie");
    if (!header) return null;
    for (const pair of header.split(/;\s*/)) {
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      if (pair.slice(0, eq) === name) {
        return decodeURIComponent(pair.slice(eq + 1));
      }
    }
    return null;
  }
}

class DocolinAuthService extends AuthService<Request, Response> {
  private readonly sessionStorage: SvelteKitCookieStorage;
  private readonly authCore: AuthKitCore;

  constructor(
    config: AuthKitConfig,
    storage: SvelteKitCookieStorage,
    client: WorkOS,
    encryption: SessionEncryption,
  ) {
    super(config, storage, client, encryption);
    this.sessionStorage = storage;
    this.authCore = new AuthKitCore(config, client, encryption);
  }

  // Mirrors AuthService.withAuth while distinguishing transient WorkOS
  // refresh outages (5xx, 408, 429, network) from permanent failures (corrupt
  // or rotated cookie password, 4xx invalid_grant/revoked refresh token) so
  // /api/session clears dead hints immediately while preserving recoverable ones.
  override async withAuth<TCustomClaims = CustomClaims>(
    request: Request,
  ): Promise<{
    auth: AuthResult<TCustomClaims>;
    refreshedSessionData?: string;
    transientAuthFailure?: boolean;
  }> {
    try {
      const encryptedSession = await this.sessionStorage.getSession(request);
      if (!encryptedSession) {
        return { auth: { user: null } };
      }

      const { claims, session, refreshed } = await this.authCore.validateAndRefresh<TCustomClaims>(
        await this.authCore.decryptSession(encryptedSession),
      );

      const auth: AuthResult<TCustomClaims> = {
        refreshToken: session.refreshToken,
        user: session.user,
        claims,
        impersonator: session.impersonator,
        accessToken: session.accessToken,
        sessionId: claims.sid,
        organizationId: claims.org_id,
        role: claims.role,
        roles: claims.roles,
        permissions: claims.permissions,
        entitlements: claims.entitlements,
        featureFlags: claims.feature_flags,
      };

      if (refreshed) {
        const refreshedSessionData = await this.authCore.encryptSession(session);
        return { auth, refreshedSessionData };
      }

      return { auth };
    } catch (error) {
      if (!isExpectedAuthError(error)) {
        const errorName = error instanceof Error ? error.name : typeof error;
        console.error("[auth] unexpected session validation error:", errorName);
      }
      return {
        auth: { user: null },
        transientAuthFailure: isTransientAuthError(error),
      };
    }
  }
}

// Lazily configured so the WORKOS_* secrets are read at request time (runtime
// env), not at module load: on Cloudflare the platform env is only available
// during a request. configure() runs once per isolate on first use, before the
// service is created.
function createService(): DocolinAuthService {
  configure({
    clientId: requireEnv("WORKOS_CLIENT_ID"),
    apiKey: requireEnv("WORKOS_API_KEY"),
    redirectUri: requireEnv("WORKOS_REDIRECT_URI"),
    cookiePassword: requireEnv("WORKOS_COOKIE_PASSWORD"),
  });
  const config = getConfigurationProvider().getConfig();
  const storage = new SvelteKitCookieStorage(config);
  return new DocolinAuthService(config, storage, getWorkOS(), sessionEncryption);
}

let instance: ReturnType<typeof createService> | null = null;
function resolveService(): ReturnType<typeof createService> {
  return (instance ??= createService());
}

// A Proxy keeps `authService` importable as a value while deferring configure()
// until the first member access, which always happens inside a request.
export const authService = new Proxy({} as ReturnType<typeof createService>, {
  get(_target, prop) {
    const target = resolveService();
    const value = Reflect.get(target, prop, target) as unknown;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- forwards arbitrary auth-service members from the lazily-created instance
    return typeof value === "function" ? value.bind(target) : value;
  },
});

export { OAuthStateMismatchError, PKCECookieMissingError };
