/**
 * src/api/client.js
 * ──────────────────────────────────────────────────────────────────────────────
 * Thin API client. Every function reads the JWT from localStorage and attaches
 * it as a Bearer token — so route handlers never need to think about auth.
 *
 * VITE_API_URL defaults to http://localhost:3001 for local dev.
 * Set it to your Railway/Render URL in Vercel's environment variable settings.
 * ──────────────────────────────────────────────────────────────────────────────
 */

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:3001';
const TOKEN_KEY = 'rad_token';
const DEMO_READ_ONLY_MESSAGE =
  'This is a read-only demo. Sign up for your own store to upload data.';

export const getToken  = ()      => localStorage.getItem(TOKEN_KEY);
export const setToken  = (token) => localStorage.setItem(TOKEN_KEY, token);
export const clearToken = ()     => localStorage.removeItem(TOKEN_KEY);

const getActiveTenantId = () => {
  try {
    const session = JSON.parse(localStorage.getItem('rad_session') || 'null');
    return typeof session?.tenantId === 'string' ? session.tenantId : null;
  } catch {
    return null;
  }
};

// Emitted whenever an authenticated request comes back 401 — the auth provider
// listens for this and returns the user to the login screen (session expiry).
const notifyUnauthorized = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('rad:unauthorized'));
  }
};

const notifyDemoReadOnly = (status, body) => {
  if (
    status === 403
    && (body?.error === DEMO_READ_ONLY_MESSAGE || body?.message === DEMO_READ_ONLY_MESSAGE)
    && typeof window !== 'undefined'
  ) {
    window.dispatchEvent(new CustomEvent('rad:demo-read-only', {
      detail: { message: DEMO_READ_ONLY_MESSAGE },
    }));
  }
};

// ── Base fetch wrapper ────────────────────────────────────────────────────────

async function apiFetch(path, options = {}) {
  const token = getToken();
  const tenantId = getActiveTenantId();

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(tenantId ? { 'x-tenant-id': tenantId } : {}),
      ...(options.headers || {}),
    },
  });

  if (!res.ok) {
    const body = await res.json().catch(() => ({ message: res.statusText }));
    notifyDemoReadOnly(res.status, body);
    const err  = new Error(
      body.message || (body.error === DEMO_READ_ONLY_MESSAGE ? DEMO_READ_ONLY_MESSAGE : 'API request failed'),
    );
    err.status = res.status;
    err.code   = body.error;   // machine-readable code, e.g. 'DUPLICATE_FILE'
    err.data   = body;
    if (res.status === 401) notifyUnauthorized();
    throw err;
  }

  return res.json();
}

// ── Public API surface ────────────────────────────────────────────────────────

export const api = {
  /** POST /api/auth/login → { token, role, tenantId } */
  login: (email, password, tenantSlug) =>
    apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password, tenantSlug }),
    }),

  /** GET /api/overview — powers BusinessOwnerDashboard */
  getOverview: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/overview${qs ? `?${qs}` : ''}`);
  },

  /**
   * GET /api/overview/baseline?storeId= — the tenant's own last-30-days
   * starting point for the scenario simulator (T12f).
   * Resolves to { baseline: { monthlyRevenue, cogsPercent, windowDays,
   * asOfDate, costIsEstimated } | null }.
   */
  getBaseline: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/overview/baseline${qs ? `?${qs}` : ''}`);
  },

  /** GET /api/alerts — powers StoreManagerDashboard anomaly feed */
  getAlerts: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/alerts${qs ? `?${qs}` : ''}`);
  },

  /** GET /api/stockout — powers StockoutPrediction */
  getStockout: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/stockout${qs ? `?${qs}` : ''}`);
  },

  /** GET /api/recommendations — powers RecommendationsPanel */
  getRecommendations: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/recommendations${qs ? `?${qs}` : ''}`);
  },

  /** POST /api/alerts/run-detection — triggers Phase 3 detection engine */
  runDetection: (params = {}) => {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`/api/alerts/run-detection${qs ? `?${qs}` : ''}`, { method: 'POST' });
  },

  /**
   * POST /api/upload — multipart file ingest (CSV/XLSX).
   * Uses XMLHttpRequest instead of fetch because fetch cannot report upload
   * byte progress. onProgress(percent) fires with real progress (0-100);
   * pipeline progress is tracked by polling getUploadStatus(jobId).
   */
  uploadFile: (storeId, file, onProgress) => {
    const token = getToken();
    const tenantId = getActiveTenantId();
    const form  = new FormData();
    form.append('storeId', storeId);
    form.append('file', file);

    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${API_BASE}/api/upload`);
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
      if (tenantId) xhr.setRequestHeader('x-tenant-id', tenantId);

      // Real upload progress (unavailable on fetch). Safely a no-op where the
      // browser lacks XMLHttpRequestUploadEvents — callers should poll the job.
      if (onProgress && xhr.upload) {
        xhr.upload.addEventListener('progress', (e) => {
          if (e && e.length > 0 && e.total > 0) {
            onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
          }
        });
      }

      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON body */ }
        if (xhr.status >= 200 && xhr.status < 300) return resolve(body);
        notifyDemoReadOnly(xhr.status, body);
        const err = new Error(
          body.message || (body.error === DEMO_READ_ONLY_MESSAGE ? DEMO_READ_ONLY_MESSAGE : 'Upload failed'),
        );
        err.status = xhr.status;
        err.code   = body.error;   // machine-readable code, e.g. 'DUPLICATE_FILE'
        err.data   = body;
        if (xhr.status === 401) notifyUnauthorized();
        reject(err);
      };
      xhr.onerror = () => {
        const err = new Error('Upload request failed');
        err.status = 0;
        err.data   = null;
        reject(err);
      };

      xhr.send(form);
    });
  },

  /** GET /api/upload/:jobId/status — poll an ingestion job's progress */
  getUploadStatus: (jobId) =>
    apiFetch(`/api/upload/${encodeURIComponent(jobId)}/status`),

  /**
   * GET /api/upload/:jobId/summary — roll-up of one import job
   * (rows, dates covered, items, units, revenue, top items).
   */
  getUploadSummary: (jobId) =>
    apiFetch(`/api/upload/${encodeURIComponent(jobId)}/summary`),

  /** PATCH /api/alerts/:id/ack — acknowledge an alert (manager/owner only) */
  acknowledgeAlert: (id) =>
    apiFetch(`/api/alerts/${encodeURIComponent(id)}/ack`, { method: 'PATCH' }),

  /** PATCH /api/alerts/:id/dismiss — dismiss an alert (manager/owner only) */
  dismissAlert: (id) =>
    apiFetch(`/api/alerts/${encodeURIComponent(id)}/dismiss`, { method: 'PATCH' }),

  /** PATCH /api/recommendations/:id/complete — mark a recommendation done */
  completeRecommendation: (id) =>
    apiFetch(`/api/recommendations/${encodeURIComponent(id)}/complete`, { method: 'PATCH' }),

  /** GET /health — used by login screen to verify server is reachable */
  health: () => apiFetch('/health'),
};
