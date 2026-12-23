import { IS_PLATFORM } from "../constants/config";

const AUTH_TOKEN_STORAGE_KEY = 'auth-token';

export const AUTH_EXPIRED_EVENT = 'cloudcli:auth-expired';
export const AUTH_TOKEN_REFRESHED_EVENT = 'cloudcli:auth-token-refreshed';

function parseJwtExp(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    return typeof payload?.exp === 'number' ? payload.exp : null;
  } catch {
    return null;
  }
}

export function applyRefreshedToken(refreshedToken, expectedToken) {
  if (!refreshedToken) return false;
  const newExp = parseJwtExp(refreshedToken);
  const nowSec = Math.floor(Date.now() / 1000);
  // Reject malformed, exp-less, or already-expired tokens (e.g. from a stale cached response)
  if (newExp === null || newExp <= nowSec) {
    return false;
  }
  const currentToken = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  // Do not resurrect a logged-out session or overwrite a newer login from an older in-flight request
  if (!currentToken || (expectedToken !== undefined && currentToken !== expectedToken)) {
    return false;
  }
  const currentExp = parseJwtExp(currentToken);
  // Never downgrade to an older or same-expiry token
  if (currentExp !== null && newExp <= currentExp) {
    return false;
  }
  localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, refreshedToken);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_TOKEN_REFRESHED_EVENT, { detail: { token: refreshedToken } }));
  }
  return true;
}

// Utility function for authenticated API calls
export const authenticatedFetch = (url, options = {}) => {
  const token = localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);

  const defaultHeaders = {};

  // Only set Content-Type for non-FormData requests
  if (!(options.body instanceof FormData)) {
    defaultHeaders['Content-Type'] = 'application/json';
  }

  if (!IS_PLATFORM && token) {
    defaultHeaders['Authorization'] = `Bearer ${token}`;
  }

  return fetch(url, {
    cache: 'no-store',
    ...options,
    headers: {
      ...defaultHeaders,
      ...options.headers,
    },
  }).then((response) => {
    const refreshedToken = response.headers.get('X-Refreshed-Token');
    if (refreshedToken && token) {
      applyRefreshedToken(refreshedToken, token);
    }

    // If the server rejects our token with 401, notify AuthContext immediately
    // so the UI transitions to the login screen instead of silently failing.
    // Guard against stale in-flight requests from before a fresh login by
    // checking that localStorage still holds the same token we sent.
    if (!IS_PLATFORM && response.status === 401 && token && localStorage.getItem(AUTH_TOKEN_STORAGE_KEY) === token) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
      }
    }

    return response;
  });
};

// API endpoints
export const api = {
  // Auth endpoints (no token required)
  auth: {
    status: () => fetch('/api/auth/status'),
    login: (username, password) => fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    register: (username, password) => fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),
    user: () => authenticatedFetch('/api/auth/user'),
    logout: () => authenticatedFetch('/api/auth/logout', { method: 'POST' }),
  },

  // Protected endpoints
  // config endpoint removed - no longer needed (frontend uses window.location)
  // After the projectName → projectId migration the path/query identifier is
  // the DB-assigned `projectId`; parameter names reflect that for clarity.
  projects: () => authenticatedFetch('/api/projects'),
  archivedProjects: () => authenticatedFetch('/api/projects/archived'),
  projectSessions: (projectId, { limit = 20, offset = 0 } = {}) => {
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    return authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/sessions?${params.toString()}`);
  },
  projectTaskmaster: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/taskmaster`),
  // Unified endpoint for persisted session messages.
  // Provider/project metadata are resolved by the backend from sessionId.
  unifiedSessionMessages: (sessionId, _provider = 'claude', { limit = null, offset = 0 } = {}) => {
    const params = new URLSearchParams();
    if (limit !== null) {
      params.append('limit', String(limit));
      params.append('offset', String(offset));
    }
    const queryString = params.toString();
    return authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/messages${queryString ? `?${queryString}` : ''}`);
  },
  renameProject: (projectId, displayName) =>
    authenticatedFetch(`/api/projects/${projectId}/rename`, {
      method: 'PUT',
      body: JSON.stringify({ displayName }),
    }),
  restoreProject: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/restore`, {
      method: 'POST',
    }),
  // Session deletion now mirrors project deletion:
  // - default: archive only (`isArchived = 1`)
  // - hardDelete: remove the row and, by default, its persisted transcript file
  deleteSession: (sessionId, hardDelete = false) => {
    const params = new URLSearchParams();
    if (hardDelete) {
      params.set('force', 'true');
    }
    const qs = params.toString();
    return authenticatedFetch(`/api/providers/sessions/${sessionId}${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });
  },
  getArchivedSessions: () =>
    authenticatedFetch('/api/providers/sessions/archived'),
  // 某个 provider 当前账号可用的模型；服务端取不到实时清单时回落到内置常量
  providerModels: (provider, { refresh = false } = {}) =>
    authenticatedFetch(
      `/api/providers/${encodeURIComponent(provider)}/models${refresh ? '?refresh=true' : ''}`,
    ),
  // 多 Agent（聊天室 / 工作流）
  multiAgent: {
    list: () => authenticatedFetch('/api/multi-agent'),
    get: (id) => authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}`),
    create: (body) => authenticatedFetch('/api/multi-agent', { method: 'POST', body: JSON.stringify(body) }),
    update: (id, body) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
    remove: (id) => authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    saveDefinition: (id, definition) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/definition`, {
        method: 'PUT',
        body: JSON.stringify({ definition }),
      }),
    startRun: (id, input = '') =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/runs`, { method: 'POST', body: JSON.stringify({ input }) }),
    listRuns: (id) => authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/runs`),
    latestRun: (id) => authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/runs/latest`),
    finishNode: (id, runId, nodeId, outcome) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/finish`,
        { method: 'POST', body: JSON.stringify({ outcome }) },
      ),
    confirmNode: (id, runId, nodeId, approved, note, rework = false) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/confirm`,
        { method: 'POST', body: JSON.stringify({ approved, note, rework }) },
      ),
    continueNode: (id, runId, nodeId) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/continue`,
        { method: 'POST' },
      ),
    stopRun: (id, runId) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST' }),
    deleteRun: (id, runId, { force = false } = {}) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}${force ? '?force=true' : ''}`,
        { method: 'DELETE' },
      ),
    restoreRun: (id, runId) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/restore`,
        { method: 'POST' },
      ),
    listThreads: (id) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/threads`),
    createThread: (id, title = '') =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/threads`, {
        method: 'POST',
        body: JSON.stringify(title ? { title } : {}),
      }),
    deleteThread: (id, threadId, { force = false } = {}) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/threads/${encodeURIComponent(threadId)}${force ? '?force=true' : ''}`,
        { method: 'DELETE' },
      ),
    restoreThread: (id, threadId) =>
      authenticatedFetch(
        `/api/multi-agent/${encodeURIComponent(id)}/threads/${encodeURIComponent(threadId)}/restore`,
        { method: 'POST' },
      ),
    messages: (id, { threadId, beforeSeq, limit } = {}) => {
      const params = new URLSearchParams();
      if (threadId !== undefined) params.set('threadId', String(threadId));
      if (beforeSeq !== undefined) params.set('beforeSeq', String(beforeSeq));
      if (limit !== undefined) params.set('limit', String(limit));
      const qs = params.toString();
      return authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/messages${qs ? `?${qs}` : ''}`);
    },
    sendMessage: (id, content, threadId = 'default') =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ content, threadId }),
      }),
    cancelQueued: (id, messageId) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' }),
    stopTurn: (id, turnId) =>
      authenticatedFetch(`/api/multi-agent/${encodeURIComponent(id)}/messages/stop`, {
        method: 'POST',
        body: JSON.stringify({ turnId }),
      }),
  },
  // 收藏：文件夹内置顶 + 转录另存一份，规避 CLI 全局保留期清理
  toggleSessionStar: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${sessionId}/toggle-star`, {
      method: 'POST',
    }),
  restoreSession: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${sessionId}/restore`, {
      method: 'POST',
    }),
  getSessionInfo: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}`),
  // session 最後使用的模型（存在後端資料庫）
  getSessionModel: (sessionId) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/model`),
  setSessionModel: (sessionId, model) =>
    authenticatedFetch(`/api/providers/sessions/${encodeURIComponent(sessionId)}/model`, {
      method: 'PUT',
      body: JSON.stringify({ model }),
    }),
  renameSession: (sessionId, summary) =>
    authenticatedFetch(`/api/providers/sessions/${sessionId}`, {
      method: 'PUT',
      body: JSON.stringify({ summary }),
    }),
  // `hardDelete` => server `?force=true` (remove DB row + Claude *.jsonl + sessions rows for path).
  deleteProject: (projectId, hardDelete = false) => {
    const params = new URLSearchParams();
    if (hardDelete) params.set('force', 'true');
    const qs = params.toString();
    return authenticatedFetch(`/api/projects/${projectId}${qs ? `?${qs}` : ''}`, {
      method: 'DELETE',
    });
  },
  searchConversationsUrl: (query, limit = 50) => {
    const token = localStorage.getItem('auth-token');
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    if (token) params.set('token', token);
    return `/api/providers/search/sessions?${params.toString()}`;
  },
  createProject: (projectData) =>
    authenticatedFetch('/api/projects/create-project', {
      method: 'POST',
      body: JSON.stringify(projectData),
    }),
  migrateLegacyProjectStars: (projectIds) =>
    authenticatedFetch('/api/projects/migrate-legacy-stars', {
      method: 'POST',
      body: JSON.stringify({ projectIds }),
    }),
  toggleProjectStar: (projectId) =>
    authenticatedFetch(`/api/projects/${encodeURIComponent(projectId)}/toggle-star`, {
      method: 'POST',
    }),
  readFile: (projectId, filePath) =>
    authenticatedFetch(`/api/projects/${projectId}/file?filePath=${encodeURIComponent(filePath)}`),
  readFileBlob: (projectId, filePath) =>
    authenticatedFetch(`/api/projects/${projectId}/files/content?path=${encodeURIComponent(filePath)}`),
  saveFile: (projectId, filePath, content) =>
    authenticatedFetch(`/api/projects/${projectId}/file`, {
      method: 'PUT',
      body: JSON.stringify({ filePath, content }),
    }),
  getFiles: (projectId, options = {}) =>
    authenticatedFetch(`/api/projects/${projectId}/files`, options),

  // File operations
  createFile: (projectId, { path, type, name }) =>
    authenticatedFetch(`/api/projects/${projectId}/files/create`, {
      method: 'POST',
      body: JSON.stringify({ path, type, name }),
    }),

  renameFile: (projectId, { oldPath, newName }) =>
    authenticatedFetch(`/api/projects/${projectId}/files/rename`, {
      method: 'PUT',
      body: JSON.stringify({ oldPath, newName }),
    }),

  deleteFile: (projectId, { path, type }) =>
    authenticatedFetch(`/api/projects/${projectId}/files`, {
      method: 'DELETE',
      body: JSON.stringify({ path, type }),
    }),

  uploadFiles: (projectId, formData) =>
    authenticatedFetch(`/api/projects/${projectId}/files/upload`, {
      method: 'POST',
      body: formData,
      headers: {}, // Let browser set Content-Type for FormData
    }),

  // TaskMaster endpoints — all addressed by DB projectId post-migration.
  taskmaster: {
    // Initialize TaskMaster in a project
    init: (projectId) =>
      authenticatedFetch(`/api/taskmaster/init/${projectId}`, {
        method: 'POST',
      }),

    // Add a new task
    addTask: (projectId, { prompt, title, description, priority, dependencies }) =>
      authenticatedFetch(`/api/taskmaster/add-task/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ prompt, title, description, priority, dependencies }),
      }),

    // Parse PRD to generate tasks
    parsePRD: (projectId, { fileName, numTasks, append }) =>
      authenticatedFetch(`/api/taskmaster/parse-prd/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ fileName, numTasks, append }),
      }),

    // Get available PRD templates
    getTemplates: () =>
      authenticatedFetch('/api/taskmaster/prd-templates'),

    // Apply a PRD template
    applyTemplate: (projectId, { templateId, fileName, customizations }) =>
      authenticatedFetch(`/api/taskmaster/apply-template/${projectId}`, {
        method: 'POST',
        body: JSON.stringify({ templateId, fileName, customizations }),
      }),

    // Update a task
    updateTask: (projectId, taskId, updates) =>
      authenticatedFetch(`/api/taskmaster/update-task/${projectId}/${taskId}`, {
        method: 'PUT',
        body: JSON.stringify(updates),
      }),
  },

  // Browse filesystem for project suggestions
  browseFilesystem: (dirPath = null) => {
    const params = new URLSearchParams();
    if (dirPath) params.append('path', dirPath);

    return authenticatedFetch(`/api/browse-filesystem?${params}`);
  },

  createFolder: (folderPath) =>
    authenticatedFetch('/api/create-folder', {
      method: 'POST',
      body: JSON.stringify({ path: folderPath }),
    }),

  // User endpoints
  user: {
    gitConfig: () => authenticatedFetch('/api/user/git-config'),
    updateGitConfig: (gitName, gitEmail) =>
      authenticatedFetch('/api/user/git-config', {
        method: 'POST',
        body: JSON.stringify({ gitName, gitEmail }),
      }),
    onboardingStatus: () => authenticatedFetch('/api/user/onboarding-status'),
    completeOnboarding: () =>
      authenticatedFetch('/api/user/complete-onboarding', {
        method: 'POST',
      }),
  },

  // Generic GET method for any endpoint
  get: (endpoint) => authenticatedFetch(`/api${endpoint}`),

  // Generic POST method for any endpoint
  post: (endpoint, body) => authenticatedFetch(`/api${endpoint}`, {
    method: 'POST',
    ...(body instanceof FormData ? { body } : { body: JSON.stringify(body) }),
  }),

  // Generic PUT method for any endpoint
  put: (endpoint, body) => authenticatedFetch(`/api${endpoint}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  }),

  // Generic DELETE method for any endpoint
  delete: (endpoint, options = {}) => authenticatedFetch(`/api${endpoint}`, {
    method: 'DELETE',
    ...options,
  }),
};
