import { randomUUID } from 'node:crypto';

import type { MessageKind } from '@/shared/types.js';

import { isRecord, validateElicitationContent } from '../../../shared/elicitation.js';

import type { ServerRequest } from './protocol/index.js';

type Notification = { kind: MessageKind } & Record<string, any>;

type Pending = {
  userId: string | number;
  threadId: string;
  turnId: string;
  instanceId: string;
  request: ServerRequest;
  message: Notification;
  reply: (result: unknown) => void;
  notify: (message: Notification) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export class CodexApprovals {
  private pending = new Map<string, Pending>();

  add(options: Omit<Pending, 'message' | 'timer'> & { item?: unknown; timeoutMs?: number }) {
    for (const [id, pending] of this.pending) {
      if (pending.instanceId === options.instanceId && pending.threadId === options.threadId
        && pending.turnId === options.turnId && pending.request.id === options.request.id) return id;
    }
    const requestId = randomUUID();
    const envTimeout = Number.parseInt(process.env.CODEX_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10);
    const effectiveTimeoutMs = options.timeoutMs !== undefined
      ? options.timeoutMs
      : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 0);
    const expiresAt = effectiveTimeoutMs > 0 ? Date.now() + effectiveTimeoutMs : undefined;
    const method = options.request.method!;
    const isPermissions = method === 'item/permissions/requestApproval';
    const isElicitation = method === 'mcpServer/elicitation/request';
    // 舊版（0.155）在參數中提供 availableDecisions；0.163 的協議已無此欄位，走下方預設集合
    const advertised = (options.request.params as { availableDecisions?: unknown } | undefined)?.availableDecisions;
    // 仅支持简单枚举决定；对象型决定（acceptWithExecpolicyAmendment、applyNetworkPolicyAmendment，
    // 见 docs/codex-runtime-protocol.md 0.163.0 记录）需要额外 UI 展示策略修正内容，暂不支持而过滤掉。
    let decisions = isElicitation ? ['accept', 'decline', 'cancel'] : isPermissions ? ['accept', 'decline']
      : Array.isArray(advertised) ? advertised.filter((d) => ['accept', 'acceptForSession', 'decline', 'cancel'].includes(d))
        : ['accept', 'decline', 'cancel'];
    // 过滤后为空（请求只提供了不支持的对象型决定）时，回退为仅拒绝，避免产出无可选项的审批卡片。
    if (decisions.length === 0) {
      console.warn(`Codex approval ${method} advertised only unsupported decisions; falling back to decline.`,
        { advertised });
      decisions = ['decline'];
    }
    const message: Notification = {
      kind: 'permission_request', provider: 'codex', sessionId: options.threadId,
      requestId, toolName: method, input: { ...options.request.params, item: options.item },
      receivedAt: new Date().toISOString(),
      context: { provider: 'codex', decisions, ...(expiresAt !== undefined ? { expiresAt } : {}), scope: isPermissions ? 'turn' : 'operation' },
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (expiresAt !== undefined) {
      timer = setTimeout(() => {
        try { this.finish(requestId, isElicitation ? 'cancel' : 'decline', 'expired'); } catch { /* Runtime disconnected. */ }
      }, Math.max(0, expiresAt - Date.now()));
      timer.unref();
    }
    this.pending.set(requestId, { ...options, message, timer });
    options.notify(message);
    return requestId;
  }

  decide(requestId: string, userId: string | number | null, threadId: string, decision: unknown) {
    const entry = this.pending.get(requestId);
    if (!entry || userId === null || String(entry.userId) !== String(userId) || entry.threadId !== threadId) return false;
    if (entry.request.method === 'mcpServer/elicitation/request') {
      if (!isRecord(decision) || !['accept', 'decline', 'cancel'].includes(String(decision.action))) return false;
      const params = entry.request.params;
      if (decision.action === 'accept' && params.mode !== 'url'
        && validateElicitationContent(params.requestedSchema, decision.content)) return false;
      this.finish(requestId, String(decision.action), 'resolved', params.mode === 'url' ? null : decision.content);
      return true;
    }
    if (!entry.message.context.decisions.includes(decision)) return false;
    this.finish(requestId, String(decision), 'resolved');
    return true;
  }

  private finish(requestId: string, decision: string, reason: string, content: unknown = null) {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    if (decision === 'decline' && !entry.message.context.decisions.includes('decline')
      && entry.message.context.decisions.includes('cancel')) decision = 'cancel';
    try {
      entry.reply(entry.request.method === 'mcpServer/elicitation/request'
        ? { action: decision, content: decision === 'accept' ? content : null, _meta: null }
        : entry.request.method === 'item/permissions/requestApproval'
        ? { permissions: decision === 'accept' ? entry.request.params?.permissions ?? {} : {}, scope: 'turn' }
        : { decision });
    } finally {
      entry.notify({ kind: 'permission_cancelled', requestId, reason, provider: 'codex', sessionId: entry.threadId });
    }
  }

  clear(instanceId: string) {
    for (const [id, entry] of this.pending) {
      if (entry.instanceId === instanceId) {
        try { this.finish(id, entry.request.method === 'mcpServer/elicitation/request' ? 'cancel' : 'decline', 'cancelled'); } catch { /* Disconnected runtime. */ }
      }
    }
  }

  /** 某使用者的待審批項目；帶 threadId 時只列該會話。 */
  listPending(userId: string | number | null, threadId?: string) {
    if (userId === null) return [];
    return [...this.pending.values()]
      .filter((entry) => String(entry.userId) === String(userId) && (!threadId || entry.threadId === threadId))
      .map(({ message }) => ({
        requestId: message.requestId,
        toolName: message.toolName,
        input: message.input,
        context: message.context,
        sessionId: message.sessionId,
        provider: 'codex' as const,
        receivedAt: message.receivedAt,
      }));
  }

  replay(userId: string | number | null, threadId: string, notify: Pending['notify']) {
    for (const entry of this.pending.values()) {
      if (userId !== null && String(entry.userId) === String(userId) && entry.threadId === threadId) {
        entry.notify = notify;
        notify(entry.message);
      }
    }
  }
}

export const codexApprovals = new CodexApprovals();
