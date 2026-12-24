import express, { type Request, type Response } from 'express';

import multer from 'multer';

import { codexOwnership } from '@/modules/codex-runtime/index.js';
import { multiAgentsDb, projectsDb } from '@/modules/database/index.js';
import { sessionMessagesDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { getCodexRuntimeInfo } from '@/shared/codex-cli-path.js';
import { providerAuthService } from '@/modules/providers/services/provider-auth.service.js';
import { providerMcpService } from '@/modules/providers/services/mcp.service.js';
import { providerModelsService } from '@/modules/providers/services/models.service.js';
import { providerSkillsService } from '@/modules/providers/services/skills.service.js';
import { sessionConversationsSearchService } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { rebuildSessionMessageLog } from '@/modules/providers/services/session-message-reconciler.service.js';
import { buildResumeCommand } from '@/modules/providers/services/session-resume.js';
import type { LLMProvider, McpScope, McpTransport, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

// 多 Agent 擁有的會話（節點／建立器／成員）：所有 /sessions/:sessionId 路由一律先驗擁有者
router.param('sessionId', (req, _res, next, value) => {
  try {
    if (typeof value === 'string') assertMultiAgentSessionAccess(req, value);
    next();
  } catch (error) {
    next(error);
  }
});

router.get('/codex/runtime', asyncHandler(async (req: Request, res: Response) => {
  const runtime = getCodexRuntimeInfo();
  const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId : null;
  res.json({ ...runtime, ownership: sessionId ? codexOwnership.status(runtime.configRoot, sessionId) : { busy: false } });
}));

const readPathParam = (value: unknown, name: string): string => {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }

  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
};

const normalizeProviderParam = (value: unknown): string =>
  readPathParam(value, 'provider').trim().toLowerCase();

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

const parseSessionId = (value: unknown): string => {
  const sessionId = readPathParam(value, 'sessionId').trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }

  return sessionId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }

  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const parseOptionalBooleanQuery = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'true') {
    return true;
  }
  if (normalized === 'false') {
    return false;
  }

  throw new AppError(`${name} must be "true" or "false".`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
};

const parseMcpScope = (value: unknown): McpScope | undefined => {
  if (value === undefined) {
    return undefined;
  }

  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    return undefined;
  }

  if (normalized === 'user' || normalized === 'local' || normalized === 'project') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP scope "${normalized}".`, {
    code: 'INVALID_MCP_SCOPE',
    statusCode: 400,
  });
};

const parseMcpTransport = (value: unknown): McpTransport => {
  const normalized = readOptionalQueryString(value);
  if (!normalized) {
    throw new AppError('transport is required.', {
      code: 'MCP_TRANSPORT_REQUIRED',
      statusCode: 400,
    });
  }

  if (normalized === 'stdio' || normalized === 'http' || normalized === 'sse') {
    return normalized;
  }

  throw new AppError(`Unsupported MCP transport "${normalized}".`, {
    code: 'INVALID_MCP_TRANSPORT',
    statusCode: 400,
  });
};

const parseMcpUpsertPayload = (payload: unknown): UpsertProviderMcpServerInput => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const name = readOptionalQueryString(body.name);
  if (!name) {
    throw new AppError('name is required.', {
      code: 'MCP_NAME_REQUIRED',
      statusCode: 400,
    });
  }

  const transport = parseMcpTransport(body.transport);
  const scope = parseMcpScope(body.scope);
  const workspacePath = readOptionalQueryString(body.workspacePath);

  return {
    name,
    transport,
    scope,
    workspacePath,
    command: readOptionalQueryString(body.command),
    args: Array.isArray(body.args) ? body.args.filter((entry): entry is string => typeof entry === 'string') : undefined,
    env: typeof body.env === 'object' && body.env !== null
      ? Object.fromEntries(
        Object.entries(body.env as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    cwd: readOptionalQueryString(body.cwd),
    url: readOptionalQueryString(body.url),
    headers: typeof body.headers === 'object' && body.headers !== null
      ? Object.fromEntries(
        Object.entries(body.headers as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
    envVars: Array.isArray(body.envVars)
      ? body.envVars.filter((entry): entry is string => typeof entry === 'string')
      : undefined,
    bearerTokenEnvVar: readOptionalQueryString(body.bearerTokenEnvVar),
    envHttpHeaders: typeof body.envHttpHeaders === 'object' && body.envHttpHeaders !== null
      ? Object.fromEntries(
        Object.entries(body.envHttpHeaders as Record<string, unknown>).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
      : undefined,
  };
};

const parseProvider = (value: unknown): LLMProvider => {
  const normalized = normalizeProviderParam(value);
  if (
    normalized === 'claude'
    || normalized === 'codex'
    || normalized === 'cursor'
    || normalized === 'antigravity'
  ) {
    return normalized;
  }

  throw new AppError(`Unsupported provider "${normalized}".`, {
    code: 'UNSUPPORTED_PROVIDER',
    statusCode: 400,
  });
};

const parseSessionModel = (payload: unknown): string => {
  const model = payload && typeof payload === 'object'
    ? (payload as Record<string, unknown>).model
    : undefined;
  if (typeof model !== 'string' || !model.trim() || model.length > 200) {
    throw new AppError('model must be a non-empty string up to 200 characters.', {
      code: 'INVALID_SESSION_MODEL',
      statusCode: 400,
    });
  }
  return model.trim();
};

const parseSessionRenameSummary = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }

  const body = payload as Record<string, unknown>;
  const summary = typeof body.summary === 'string' ? body.summary.trim() : '';
  if (!summary) {
    throw new AppError('Summary is required.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  if (summary.length > 500) {
    throw new AppError('Summary must not exceed 500 characters.', {
      code: 'INVALID_SESSION_SUMMARY',
      statusCode: 400,
    });
  }

  return summary;
};

const parseSessionSearchQuery = (value: unknown): string => {
  const query = readOptionalQueryString(value) ?? '';
  if (query.length < 2) {
    throw new AppError('Query must be at least 2 characters', {
      code: 'INVALID_SEARCH_QUERY',
      statusCode: 400,
    });
  }

  return query;
};

const parseSessionSearchLimit = (value: unknown): number => {
  const raw = readOptionalQueryString(value);
  if (!raw) {
    return 50;
  }

  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new AppError('limit must be a valid integer.', {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }

  return Math.max(1, Math.min(parsed, 100));
};

router.get(
  '/:provider/auth/status',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.getProviderAuthStatus(provider);
    res.json(createApiSuccessResponse(status));
  }),
);

router.post(
  '/:provider/install',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const status = await providerAuthService.installProviderCli(provider);
    res.json(createApiSuccessResponse(status));
  }),
);

// ----------------- Models routes -----------------
router.get(
  '/:provider/models',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const refresh = parseOptionalBooleanQuery(req.query.refresh, 'refresh') === true;
    const result = await providerModelsService.listProviderModels(provider, { refresh });
    res.json(createApiSuccessResponse(result));
  }),
);

// ----------------- Skills routes -----------------
router.get(
  '/:provider/skills',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const skills = await providerSkillsService.listProviderSkills(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, skills }));
  }),
);

// ----------------- MCP routes -----------------
router.get(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const scope = parseMcpScope(req.query.scope);

    if (scope) {
      const servers = await providerMcpService.listProviderMcpServersForScope(provider, scope, { workspacePath });
      res.json(createApiSuccessResponse({ provider, scope, servers }));
      return;
    }

    const groupedServers = await providerMcpService.listProviderMcpServers(provider, { workspacePath });
    res.json(createApiSuccessResponse({ provider, scopes: groupedServers }));
  }),
);

router.post(
  '/:provider/mcp/servers',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const payload = parseMcpUpsertPayload(req.body);
    const server = await providerMcpService.upsertProviderMcpServer(provider, payload);
    res.status(201).json(createApiSuccessResponse({ server }));
  }),
);

router.delete(
  '/:provider/mcp/servers/:name',
  asyncHandler(async (req: Request, res: Response) => {
    const provider = parseProvider(req.params.provider);
    const scope = parseMcpScope(req.query.scope);
    const workspacePath = readOptionalQueryString(req.query.workspacePath);
    const result = await providerMcpService.removeProviderMcpServer(provider, {
      name: readPathParam(req.params.name, 'name'),
      scope,
      workspacePath,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/mcp/servers/global',
  asyncHandler(async (req: Request, res: Response) => {
    const payload = parseMcpUpsertPayload(req.body);
    if (payload.scope === 'local') {
      throw new AppError('Global MCP add supports only "user" or "project" scopes.', {
        code: 'INVALID_GLOBAL_MCP_SCOPE',
        statusCode: 400,
      });
    }

    const results = await providerMcpService.addMcpServerToAllProviders({
      ...payload,
      scope: payload.scope === 'user' ? 'user' : 'project',
    });
    res.status(201).json(createApiSuccessResponse({ results }));
  }),
);

// ----------------- Session routes -----------------
router.get(
  '/sessions/archived',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions = sessionsService.listArchivedSessions();
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const force = parseOptionalBooleanQuery(req.query.force, 'force') ?? false;
    const deletedFromDisk = parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force;
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
      force,
      deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/restore',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/toggle-star',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = await sessionsService.toggleSessionStar(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.put(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
  }),
);

function reqUserId(req: Request): string | null {
  const user = (req as Request & { user?: { id?: number | string; userId?: number | string } }).user;
  const uid = user?.id ?? user?.userId;
  return uid === undefined || uid === null ? null : String(uid);
}

/** 若該會話屬於多 Agent，檢查呼叫者是否為擁有者（非擁有者回傳 404 避免洩漏存在性） */
function assertMultiAgentSessionAccess(req: Request, sessionId: string): void {
  const owner = multiAgentsDb.getMultiAgentSessionOwner(sessionId);
  if (!owner) return;
  const uid = reqUserId(req);
  if (!uid || uid !== String(owner.userId)) {
    throw new AppError('Session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
}

/** 工作流節點會話：回傳所屬工作流與節點標題（只給擁有者） */
function workflowOf(req: Request, sessionId: string) {
  const entry = multiAgentsDb.getWorkflowSession(sessionId);
  const uid = reqUserId(req);
  if (!entry || !uid || uid !== String(entry.userId)) return null;
  const run = multiAgentsDb.getRun(entry.multiAgentId, entry.runId);
  const agent = multiAgentsDb.getById(entry.multiAgentId);
  const nodes = (run?.definition ?? (agent?.definition as { nodes?: Array<{ id: string; title: string; provider?: string }> } | null))?.nodes;
  const node = nodes?.find((n) => n.id === entry.nodeId);
  return {
    multiAgentId: entry.multiAgentId,
    runId: entry.runId,
    nodeId: entry.nodeId,
    nodeTitle: node?.title ?? null,
    provider: node?.provider ?? 'claude',
    workspacePath: agent?.workspacePath ?? null,
  };
}

/** 聊天室成員會話：回傳所屬聊天室的 provider、成員名稱與工作目錄（只給擁有者） */
function memberSessionOf(req: Request, sessionId: string) {
  const entry = multiAgentsDb.getMemberSessionMeta(sessionId);
  const uid = reqUserId(req);
  if (!entry || !uid || uid !== String(entry.userId)) return null;
  return entry;
}

/**
 * 按 id 取得會話的 provider 與專案（node-live-session D6）：工作流節點與聊天室成員會話不在側邊欄，
 * 聊天頁從 URL 打開時要靠它組出專案上下文；剛啟動尚未由檔案同步器寫入 sessions 表時，從多 Agent 登記表回退。
 */
router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    assertMultiAgentSessionAccess(req, sessionId);
    const row = sessionsDb.getSessionById(sessionId);
    const wf = workflowOf(req, sessionId);
    const member = !wf ? memberSessionOf(req, sessionId) : null;
    if (!row && !wf && !member) throw new AppError('Session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    const projectPath = row?.project_path ?? wf?.workspacePath ?? member?.workspacePath ?? null;
    const project = projectPath
      ? projectsDb.getProjectPath(projectPath) ?? projectsDb.createProjectPath(projectPath).project
      : null;
    res.json(createApiSuccessResponse({
      sessionId,
      provider: row?.provider ?? wf?.provider ?? member?.provider ?? 'claude',
      projectPath,
      projectId: project?.project_id ?? null,
      summary: row?.custom_name ?? wf?.nodeTitle ?? member?.memberName ?? '',
      workflow: wf ? { multiAgentId: wf.multiAgentId, runId: wf.runId, nodeId: wf.nodeId, nodeTitle: wf.nodeTitle } : null,
    }));
  }),
);

// session 最後使用的模型存在資料庫，跨重啟、跨版本、跨瀏覽器保留
router.get(
  '/sessions/:sessionId/model',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    res.json(createApiSuccessResponse(sessionsService.getSessionModel(sessionId)));
  }),
);

// 會話產物（design D15）：provider 由索引決定，未實作 listArtifacts 的 provider 回傳 []
router.get(
  '/sessions/:sessionId/artifacts',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const indexed = sessionsDb.getSessionById(sessionId);
    if (!indexed) {
      throw new AppError('Session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    const { sessions } = providerRegistry.resolveProvider(indexed.provider);
    const artifacts = sessions.listArtifacts ? await sessions.listArtifacts(sessionId) : [];
    res.json(createApiSuccessResponse({ artifacts }));
  }),
);

// 聊天页标题处的「会话信息」：外部终端接续会话、或把转录文件交给 AI 排查时用
router.get(
  '/sessions/:sessionId/resume-info',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const indexed = sessionsDb.getSessionById(sessionId);
    if (!indexed) {
      throw new AppError('Session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }

    // 索引里的 session_id 即各 CLI 的原生 ID。
    const provider = indexed.provider || readOptionalQueryString(req.query.provider) || 'claude';
    res.json(createApiSuccessResponse({
      sessionId,
      provider,
      nativeId: sessionId,
      transcriptPath: indexed.jsonl_path,
      resumeCommand: buildResumeCommand(provider, sessionId, indexed.project_path),
    }));
  }),
);

router.put(
  '/sessions/:sessionId/model',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const model = parseSessionModel(req.body);
    res.json(createApiSuccessResponse(sessionsService.setSessionModel(sessionId, model)));
  }),
);

router.get(
  '/sessions/:sessionId/messages/diagnostics',
  asyncHandler(async (req: Request, res: Response) => {
    if (process.env.NODE_ENV === 'production') {
      throw new AppError('Message log diagnostics are only available in development.', {
        code: 'NOT_FOUND',
        statusCode: 404,
      });
    }
    const sessionId = parseSessionId(req.params.sessionId);
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const journal = sessionMessagesDb.listAll(sessionId).map((row) => row.payload);
    const history = await providerRegistry
      .resolveProvider(session.provider)
      .sessions
      .fetchHistory(sessionId, {
        limit: null,
        projectPath: session.project_path ?? '',
      });
    const journalIds = new Set(journal.map((message) => message.id));
    const historyIds = new Set(history.messages.map((message) => message.id));
    res.json(createApiSuccessResponse({
      sessionId,
      provider: session.provider,
      journalCount: journal.length,
      historyCount: history.messages.length,
      journalOnly: journal.filter((message) => !historyIds.has(message.id)).map((message) => ({
        id: message.id,
        kind: message.kind,
        role: message.role,
      })),
      historyOnly: history.messages.filter((message) => !journalIds.has(message.id)).map((message) => ({
        id: message.id,
        kind: message.kind,
        role: message.role,
      })),
    }));
  }),
);

router.post(
  '/sessions/:sessionId/messages/rebuild',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }
    const history = await providerRegistry
      .resolveProvider(session.provider)
      .sessions
      .fetchHistory(sessionId, {
        limit: null,
        projectPath: session.project_path ?? '',
      });
    const messages = rebuildSessionMessageLog(
      sessionId,
      history.messages,
      session.provider as LLMProvider,
    );
    res.json(createApiSuccessResponse({
      sessionId,
      provider: session.provider,
      count: messages.length,
    }));
  }),
);

router.get(
  '/sessions/:sessionId/messages',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const limitRaw = readOptionalQueryString(req.query.limit);
    const offsetRaw = readOptionalQueryString(req.query.offset);
    const beforeSeqRaw = readOptionalQueryString(req.query.beforeSeq);

    let limit: number | null = null;
    if (limitRaw !== undefined) {
      const parsedLimit = Number.parseInt(limitRaw, 10);
      if (Number.isNaN(parsedLimit) || parsedLimit < 0) {
        throw new AppError('limit must be a non-negative integer.', {
          code: 'INVALID_QUERY_PARAMETER',
          statusCode: 400,
        });
      }
      limit = parsedLimit;
    }

    let offset = 0;
    if (offsetRaw !== undefined) {
      const parsedOffset = Number.parseInt(offsetRaw, 10);
      if (Number.isNaN(parsedOffset) || parsedOffset < 0) {
        throw new AppError('offset must be a non-negative integer.', {
          code: 'INVALID_QUERY_PARAMETER',
          statusCode: 400,
        });
      }
      offset = parsedOffset;
    }

    let beforeSeq: number | null = null;
    if (beforeSeqRaw !== undefined) {
      const parsedBeforeSeq = Number(beforeSeqRaw);
      if (!Number.isFinite(parsedBeforeSeq)) {
        throw new AppError('beforeSeq must be a finite number.', {
          code: 'INVALID_QUERY_PARAMETER',
          statusCode: 400,
        });
      }
      beforeSeq = parsedBeforeSeq;
    }

    const result = await sessionsService.fetchHistory(sessionId, {
      limit,
      offset,
      beforeSeq,
    });
    res.json(result);
  }),
);

router.get('/search/sessions', asyncHandler(async (req: Request, res: Response) => {
  const query = parseSessionSearchQuery(req.query.q);
  const limit = parseSessionSearchLimit(req.query.limit);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const abortController = new AbortController();
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  try {
    const { unsearchableProviders } = await sessionConversationsSearchService.search({
      query,
      limit,
      signal: abortController.signal,
      onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
        if (closed) {
          return;
        }

        if (projectResult) {
          res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
          return;
        }

        res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
      },
    });

    if (!closed) {
      res.write(`event: done\ndata: ${JSON.stringify({ unsearchableProviders })}\n\n`);
    }
  } catch (error) {
    console.error('Error searching conversations:', error);
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
    }
  } finally {
    if (!closed) {
      res.end();
    }
  }
}));

export default router;
