import { AppMeshClient } from "appmesh";
import { ElMessage, ElMessageBox } from "element-plus";
import { HttpStatus } from "./constants";
import { REQUEST_TIMEOUT_MS, getAccessToken, hasSession, refreshSession, ensureFreshToken } from "./oidc";
import store from "@/store";
import router from "@/router";

// Calls the UI waits on behind a spinner it cannot dismiss: sign-in, the per-load
// session check and the forward probe all rest on the principal.
const IDENTITY_PATHS = new Set(["/appmesh/principals/self", "/appmesh/principals/self/permissions"]);

/** Vue-specific AppMeshClient with UI integration. */
export class VueAppMeshClient extends AppMeshClient {
  constructor(options = {}) {
    super(options.baseURL, options.sslConfig);
  }

  /**
   * Single interception point for every API call:
   * 1. refresh a near-expiry token BEFORE the request goes out (no 401 at all);
   * 2. on a 401, silently refresh and retry once — the user only sees an error
   *    when the refresh fails or the fresh token is still rejected.
   */
  async _request(method, path, body = null, options = {}) {
    if (hasSession()) {
      const token = await ensureFreshToken();
      if (token) this.setBearerToken(token);
    }

    // The SDK transport has no timeout, so an unanswered identity call would keep the spinner
    // up forever. Only those calls are bounded: sync run, file transfer and long polls are slow by design.
    const send = () => {
      const pending = super._request(method, path, body, options);
      return IDENTITY_PATHS.has(path) ? this._withTimeout(pending) : pending;
    };

    try {
      return await send();
    } catch (error) {
      if (error?.statusCode !== HttpStatus.UNAUTHORIZED || !hasSession()) throw error;

      // Bearer rejected: one silent refresh + retry; report only if that fails.
      const token = await refreshSession();
      if (!token) this._sessionExpired(error);
      this.setBearerToken(token);

      try {
        return await send();
      } catch (retryError) {
        if (retryError?.statusCode === HttpStatus.UNAUTHORIZED) {
          this._sessionExpired(retryError);
        }
        throw retryError;
      }
    }
  }

  // The request itself cannot be cancelled: a late answer is ignored.
  _withTimeout(pending) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(this.onError(new Error(
          `No answer within ${REQUEST_TIMEOUT_MS / 1000} seconds: the server or the forward target may be unreachable`
        )));
      }, REQUEST_TIMEOUT_MS);
    });
    return Promise.race([pending, timeout]).finally(() => clearTimeout(timer));
  }

  _markToasted(error) {
    if (error && typeof error === "object" && Object.isExtensible(error)) {
      Object.defineProperty(error, "_toasted", { value: true, writable: true, configurable: true });
    }
  }

  /** Refresh failed or a fresh token was still rejected: the session is dead. */
  _sessionExpired(error) {
    ElMessage({
      message: "Session expired, please sign in again",
      type: "error",
      duration: 5000,
      grouping: true,
    });
    this._markToasted(error);
    forceRelogin();
    throw error;
  }

  onError(error) {
    if (error?.statusCode === HttpStatus.UNAUTHORIZED) {
      // 401 = bearer missing/expired. With a session, _request owns the silent
      // refresh + retry, so stay quiet here; without one, go to login.
      if (hasSession()) return error;
      forceRelogin();
    }
    // 403/503 keep the session: the token is valid, only the action is not allowed.
    if (error?.statusCode === HttpStatus.EXPECTATION_FAILED) {
      // 417 is the daemon's answer when the app behind a request no longer
      // exists — what an in-flight output poll gets once its run is deleted.
      // Every caller already reads that as "the run is over" and reports it in
      // place, so a toast here is pure noise.
      return error;
    }

    // Grouped toast: poll loops can fire the same error repeatedly.
    ElMessage({
      message: error?.message || "Unknown error occurred",
      type: "error",
      duration: 5000,
      grouping: true,
    });
    this._markToasted(error);

    return error;
  }
}

/** Drop the local session and go to login (loop-guarded). */
export function forceRelogin() {
  // A modal confirm teleports to <body> and survives the route change to
  // /login; a background expiry must not strand it there.
  ElMessageBox.close();
  store.dispatch("user/logout").catch((err) => console.error("Logout error:", err));
  const currentPath = router.currentRoute.value.path;
  if (!currentPath.startsWith("/login")) {
    const redirectParam = encodeURIComponent(router.currentRoute.value.fullPath);
    router.push(`/login?redirect=${redirectParam}`);
  }
}

const INSTANCE_KEY = "__APP_MESH_CLIENT__";

/** Client with the current Dex bearer re-attached per call (refresh picked up without rebuild). */
export function getClient() {
  if (!window[INSTANCE_KEY]) {
    window[INSTANCE_KEY] = new VueAppMeshClient();
  }

  const client = window[INSTANCE_KEY];
  // Always resync from the store: a cleared setting must clear the client (login clears forwarding).
  client.forwardingHost = store.getters?.forwarding || null;

  const token = getAccessToken();
  if (token) {
    client.setBearerToken(token);
  } else {
    client.clearBearerToken();
  }

  return client;
}

/** Clear the client instance. */
export function clearClient() {
  window[INSTANCE_KEY] = null;
}

/** Task-payload token: the engine authenticates from `token` INSIDE the payload; same Dex bearer token. */
export function getWorkflowToken() {
  return ensureFreshToken();
}
