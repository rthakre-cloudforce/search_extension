/**
 * inject-auth.js
 * -----------------------------------------------------------------------
 * Runs in the PAGE's own JS context (world: "MAIN" in manifest.json),
 * NOT the isolated content-script world. This is required because we
 * need to wrap the page's real `fetch` to see the Authorization header
 * nebulaONE's own app code attaches to its API calls (a Bearer JWT).
 *
 * >>> CONFIRMED <<< every nebulaONE internal API call carries:
 *   Authorization: Bearer <JWT>
 * (verified directly from DevTools Headers tab on multiple endpoints).
 *
 * Content scripts run in an isolated world and can't see this token any
 * other way (it's attached in-memory per-request, not reliably readable
 * from localStorage/sessionStorage for every auth setup — nebulaONE
 * uses Microsoft 365 / MSAL login under the hood).
 *
 * Once captured, we relay it to indexer.js (which runs in the isolated
 * content-script world) via window.postMessage.
 * -----------------------------------------------------------------------
 */

(function interceptAuth() {
  const originalFetch = window.fetch;

  window.fetch = async function (...args) {
    try {
      const [resource, init] = args;
      const headers = init?.headers;

      let authHeader = null;
      if (headers) {
        if (headers instanceof Headers) {
          authHeader = headers.get("Authorization") || headers.get("authorization");
        } else if (typeof headers === "object") {
          authHeader = headers.Authorization || headers.authorization;
        }
      }

      if (authHeader && authHeader.startsWith("Bearer ")) {
        const token = authHeader.replace("Bearer ", "");
        window.postMessage({ type: "NEBULA_FTS_TOKEN", token }, "*");
      }
    } catch (e) {
      // Never let interception errors break the page's real fetch calls.
    }

    return originalFetch.apply(this, args);
  };

  // Also wrap XMLHttpRequest, in case any nebulaONE calls use XHR instead
  // of fetch (belt-and-suspenders — cheap to add, costs nothing if unused).
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      if (name && name.toLowerCase() === "authorization" && value?.startsWith("Bearer ")) {
        const token = value.replace("Bearer ", "");
        window.postMessage({ type: "NEBULA_FTS_TOKEN", token }, "*");
      }
    } catch (e) {
      // Never let interception errors break the real request.
    }
    return originalSetRequestHeader.apply(this, arguments);
  };
})();
