/**
 * 聊天室調度器（multi-agent-workspace design D6）。
 * 每聊天室同時只跑一個回合；忙碌時使用者訊息排隊，本輪結束後依序處理。
 */
import { multiAgentsDb, type MemberSession } from '@/modules/database/index.js';
import { sendToUser } from '@/modules/websocket/index.js';

import {
  addressedMemberIds,
  MEMBER_DEFAULT_PERMISSION_MODE,
  resolveMentions,
  USER_NAME,
  type ChatMember,
  type ChatMessage,
  type ChatroomDef,
  type MultiAgent,
} from '../../../../shared/multiAgent.js';
import { PROVIDER_INFO } from '../../../../shared/providers.js';

import { AgentCall, takeRecentWithin, truncateCodePoints, type RuntimeResolver } from './agent-call.js';

export const MEMBER_TIMEOUT_MS: number | undefined = undefined;
export const REPLAY_MAX_MESSAGES = 200;
export const REPLAY_MAX_CHARS = 120_000;
export const REPLAY_SINGLE_MESSAGE_MAX_CHARS = 30_000;

type Publish = (userId: string | number, event: unknown) => void;
type Agent = MultiAgent & { userId: number };

export type ChatroomDispatcherDeps = {
  resolveRuntime?: RuntimeResolver;
  publish?: Publish;
  timeoutMs?: number;
};

type ActiveTurn = {
  /** 刪除時停止派發下一則排隊訊息；一般停止回合不影響佇列。 */
  drain?: boolean;
  multiAgentId: string;
  threadId: string;
  turnId: string;
  stopping: boolean;
  call: AgentCall | null;
  done: Promise<void>;
};

const threadKey = (multiAgentId: string, threadId = 'default') => `${multiAgentId}:${threadId}`;

const codePoints = (text: string) => [...text].length;

type SeenSettings = NonNullable<MemberSession['seen']>;

function seenOf(member: ChatMember, def: ChatroomDef): SeenSettings {
  return {
    name: member.name,
    persona: member.persona,
    rulesText: def.rules.text,
    maxReplyChars: def.rules.maxReplyChars ?? 0,
    allowAiMentions: def.rules.allowAiMentions,
  };
}

/** 與 session 上次看到的設定比對，產生「設定已更新」提示（不重建 session）。改回原值則沒有提示。 */
export function settingNotes(session: MemberSession, member: ChatMember, def: ChatroomDef): string[] {
  const notes: string[] = [];
  const seen = session.seen;
  const now = seenOf(member, def);
  if (seen) {
    if (seen.name !== now.name) notes.push(`你的名稱已改為「${now.name}」`);
    if (seen.persona !== now.persona) notes.push(`你的人設已更新為：${now.persona}`);
    if (seen.rulesText !== now.rulesText) {
      notes.push(now.rulesText ? `群規已更新：${now.rulesText}` : '群規已清除');
    }
    if (seen.allowAiMentions !== now.allowAiMentions) {
      notes.push(now.allowAiMentions ? '現在可以 @ 其他成員請其接話' : '現在不可以 @ 其他成員');
    }
  }
  return notes;
}

/** session 是否必須重建：換 provider，或同 provider 換模型但不支援跨模型續接 */
export function needsNewSession(session: MemberSession | undefined, member: ChatMember): boolean {
  if (!session) return true;
  if (session.provider !== member.provider) return true;
  if (session.model !== member.model && !PROVIDER_INFO[member.provider].capabilities.resumeAcrossModels) return true;
  return false;
}

function formatTranscript(messages: ChatMessage[]): string {
  return messages.map((m) => {
    const who = m.authorKind === 'user' ? '使用者' : m.authorKind === 'system' ? '系統' : (m.author?.name ?? '成員');
    return `[${who}] ${m.content}`;
  }).join('\n');
}

export function buildMemberPrompt(input: {
  member: ChatMember;
  def: ChatroomDef;
  history: ChatMessage[];
  historyTruncated: boolean;
  isNewSession: boolean;
  notes: string[];
}): string {
  const { member, def, history, historyTruncated, isNewSession, notes } = input;
  const others = def.members.filter((m) => m.id !== member.id).map((m) => m.name);
  const rules = [
    def.rules.allowAiMentions && others.length
      ? `如需其他成員接話，在一行最開頭寫 @名稱（${others.join('、')}）；沒有必要時不要提及。`
      : '不要 @ 其他成員，也不要替其他成員發言。',
    '只代表你自己的角色發言，避免重複他人已說過的內容與客套話。',
  ];
  const parts: string[] = [];
  if (isNewSession) {
    parts.push(
      `你在一個群聊中扮演「${member.name}」。`,
      member.persona ? `## 你的人設\n${member.persona}` : '',
      others.length ? `群聊中的其他成員：${others.join('、')}。` : '',
      def.rules.text ? `## 群規\n${def.rules.text}` : '',
      `## 發言限制\n${rules.map((r) => `- ${r}`).join('\n')}`,
    );
  }
  if (notes.length) parts.push(`## 設定更新\n${notes.map((n) => `- ${n}`).join('\n')}`);
  if (history.length) {
    parts.push(`## ${isNewSession ? '最近的群聊紀錄' : '上次發言後的新訊息'}${historyTruncated ? '（較早內容已省略）' : ''}\n${formatTranscript(history)}`);
  }
  parts.push(
    `請以「${member.name}」的身份回覆。`,
    // 每輪都附：續接的 session 不重送人設與群規，但派工語法必須每輪可見
    `## 發言格式\n- 要讓某人接話，就把 @名稱 放在一行的最開頭，後面寫給他的話；寫在句子中間的 @ 不會觸發任何人。\n- 回覆使用者時第一行以 @${USER_NAME} 開頭；需要使用者拍板時不要同時派工，等使用者回覆後再派。`,
  );
  return parts.filter(Boolean).join('\n\n');
}

/** 只截短傳給模型的副本；保留本輪最新使用者要求與最近成員輸出。 */
function replayHistory(history: ChatMessage[]) {
  const request = [...history].reverse().find((message) => message.authorKind === 'user');
  let clipped = false;
  const candidates = history.filter((message) => message !== request).map((message) => {
    const content = truncateCodePoints(message.content, REPLAY_SINGLE_MESSAGE_MAX_CHARS);
    if (content === null) return message;
    clipped = true;
    return { ...message, content };
  });
  // 為最新使用者要求至少保留一半預算；若歷史訊息較少，剩餘預算全數留給最新使用者要求
  const rawReqLen = request ? codePoints(request.content) : 0;
  const reservedForRequest = Math.min(rawReqLen, Math.floor(REPLAY_MAX_CHARS / 2));
  const recent = takeRecentWithin(
    candidates,
    (message) => codePoints(message.content),
    REPLAY_MAX_MESSAGES - (request ? 1 : 0),
    REPLAY_MAX_CHARS - reservedForRequest,
  );
  const usedByRecent = recent.items.reduce((sum, m) => sum + codePoints(m.content), 0);
  const requestBudget = Math.max(reservedForRequest, REPLAY_MAX_CHARS - usedByRecent);
  const clippedRequest = request ? truncateCodePoints(request.content, requestBudget) : null;
  if (clippedRequest !== null) clipped = true;
  const requestContent = request ? (clippedRequest ?? request.content) : '';
  const items = request ? [...recent.items, { ...request, content: requestContent }] : recent.items;
  return { items: items.sort((a, b) => a.seq - b.seq), truncated: clipped || recent.truncated };
}

export class ChatroomDispatcher {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly deleting = new Set<string>();
  private readonly deletingThreads = new Set<string>();
  private readonly publish: Publish;
  private readonly resolveRuntime?: RuntimeResolver;
  private readonly timeoutMs: number | undefined;

  constructor(deps: ChatroomDispatcherDeps = {}) {
    this.publish = deps.publish ?? sendToUser;
    this.resolveRuntime = deps.resolveRuntime;
    this.timeoutMs = deps.timeoutMs ?? MEMBER_TIMEOUT_MS;
  }

  isBusy(multiAgentId: string, threadId?: string): boolean {
    if (threadId !== undefined) {
      return this.active.has(threadKey(multiAgentId, threadId));
    }
    return [...this.active.values()].some((t) => t.multiAgentId === multiAgentId);
  }

  isDeleting(multiAgentId: string): boolean {
    return this.deleting.has(multiAgentId);
  }

  markDeleting(multiAgentId: string): void {
    this.deleting.add(multiAgentId);
  }

  clearDeleting(multiAgentId: string): void {
    this.deleting.delete(multiAgentId);
  }

  isDeletingThread(multiAgentId: string, threadId = 'default'): boolean {
    return this.deleting.has(multiAgentId) || this.deletingThreads.has(threadKey(multiAgentId, threadId));
  }

  markDeletingThread(multiAgentId: string, threadId = 'default'): void {
    this.deletingThreads.add(threadKey(multiAgentId, threadId));
  }

  clearDeletingThread(multiAgentId: string, threadId = 'default'): void {
    this.deletingThreads.delete(threadKey(multiAgentId, threadId));
  }

  /** 送出使用者訊息。忙碌時排隊；否則立即開始回合。 */
  send(agent: Agent, content: string, threadId = 'default'): ChatMessage {
    if (this.isDeletingThread(agent.id, threadId)) {
      throw new Error('Chatroom or thread is deleting');
    }
    const message = multiAgentsDb.appendMessage({
      multiAgentId: agent.id, threadId, turnId: null, authorKind: 'user', memberId: null, author: null,
      content, status: 'queued', finishReason: null,
    });
    multiAgentsDb.touch(agent.id);
    this.emitMessage(agent, message);
    this.pump(agent.id, threadId);
    return message;
  }

  /** 停止指定回合；回合已結束或不符時回傳 false（無副作用）。 */
  async stop(multiAgentId: string, turnId: string): Promise<boolean> {
    const turn = [...this.active.values()].find((t) => t.multiAgentId === multiAgentId && t.turnId === turnId);
    if (!turn) return false;
    if (!turn.stopping) {
      turn.stopping = true;
      multiAgentsDb.updateTurn(turnId, 'stopping');
      await turn.call?.abort();
    }
    return true;
  }

  async stopAndWaitThread(multiAgentId: string, threadId: string): Promise<void> {
    const turn = this.active.get(threadKey(multiAgentId, threadId));
    if (!turn) return;
    turn.drain = true;
    await this.stop(multiAgentId, turn.turnId);
    await turn.done;
  }

  async stopAndWait(multiAgentId: string): Promise<void> {
    const turns = [...this.active.values()].filter((t) => t.multiAgentId === multiAgentId);
    if (!turns.length) return;
    for (const turn of turns) turn.drain = true;
    await Promise.all(turns.map((turn) => this.stop(multiAgentId, turn.turnId)));
    await Promise.all(turns.map((turn) => turn.done));
  }

  /** 等待目前回合與所有排隊訊息處理完（測試用） */
  async idle(multiAgentId: string): Promise<void> {
    while (this.isBusy(multiAgentId)) {
      await Promise.all(
        [...this.active.values()].filter((t) => t.multiAgentId === multiAgentId).map((t) => t.done),
      );
    }
  }

  /** 若空閒則處理下一則排隊訊息 */
  pump(multiAgentId: string, threadId = 'default'): void {
    const key = threadKey(multiAgentId, threadId);
    if (this.active.has(key) || this.isDeletingThread(multiAgentId, threadId)) return;
    const agent = multiAgentsDb.getById(multiAgentId);
    const next = agent?.definition ? multiAgentsDb.nextQueuedMessage(multiAgentId, threadId) : null;
    if (!agent || !next) return;
    const def = agent.definition as ChatroomDef;
    const turnRow = multiAgentsDb.createTurn(agent.id, next.id, def, threadId);
    const turn: ActiveTurn = {
      multiAgentId: agent.id,
      threadId,
      turnId: turnRow.id,
      stopping: false,
      call: null,
      done: Promise.resolve(),
    };
    this.active.set(key, turn);
    turn.done = this.runTurn(agent, def, next, turn)
      .catch((error) => console.error('[multi-agent] turn failed', error))
      .finally(() => {
        this.active.delete(key);
        if (!turn.drain) this.pump(agent.id, threadId);
      });
  }

  private async runTurn(agent: Agent, def: ChatroomDef, trigger: ChatMessage, turn: ActiveTurn): Promise<void> {
    const promoted = multiAgentsDb.promoteQueuedMessage(agent.id, trigger.id, turn.turnId);
    if (!promoted) {
      // 排隊期間被使用者取消
      multiAgentsDb.updateTurn(turn.turnId, 'stopped', true);
      return;
    }
    this.emitMessage(agent, promoted);
    this.emitTurn(agent, turn.turnId, 'running', turn.threadId);

    const queue = resolveMentions(promoted.content, def.members, def.rules.unmentionedBehavior);
    let replies = 0;
    let limitHit = false;

    while (queue.length && !turn.stopping) {
      if (replies >= def.rules.maxAiRepliesPerTurn) { limitHit = true; break; }
      const nextId = queue.shift();
      const member = def.members.find((m) => m.id === nextId);
      if (!member) continue;
      replies += 1;
      const reply = await this.memberSpeak(agent, def, member, turn);
      if (turn.stopping || !reply || !def.rules.allowAiMentions || reply.finishReason) continue;
      const mentioned = addressedMemberIds(reply.content, def.members);
      const targets = mentioned === 'all' ? def.members.map((m) => m.id) : mentioned;
      for (const id of targets) if (id !== member.id) queue.push(id);
    }
    if (!turn.stopping && (limitHit || (queue.length && replies >= def.rules.maxAiRepliesPerTurn))) {
      const notice = multiAgentsDb.appendMessage({
        multiAgentId: agent.id, threadId: turn.threadId, turnId: turn.turnId, authorKind: 'system', memberId: null, author: null,
        content: '已達本輪發言上限', status: 'done', finishReason: null,
      });
      this.emitMessage(agent, notice);
    }
    const status = turn.stopping ? 'stopped' : 'completed';
    multiAgentsDb.updateTurn(turn.turnId, status, true);
    multiAgentsDb.touch(agent.id);
    this.emitTurn(agent, turn.turnId, status, turn.threadId);
  }

  private async memberSpeak(agent: Agent, def: ChatroomDef, member: ChatMember, turn: ActiveTurn): Promise<ChatMessage | null> {
    const sessions = multiAgentsDb.getMemberSessions(agent.id, turn.threadId);
    const saved = sessions[member.id];
    const rebuild = needsNewSession(saved, member);
    const session = rebuild ? undefined : saved;

    const notes = session ? settingNotes(session, member, def) : [];
    const historyAll = session
      ? multiAgentsDb.listMessagesAfter(agent.id, session.lastDeliveredSeq, turn.threadId)
      : multiAgentsDb.listMessagesAfter(agent.id, 0, turn.threadId);
    const replay = replayHistory(historyAll);

    const message = multiAgentsDb.appendMessage({
      multiAgentId: agent.id, threadId: turn.threadId, turnId: turn.turnId, authorKind: 'member', memberId: member.id,
      author: {
        name: member.name,
        provider: member.provider,
        model: member.model,
        color: member.color,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      },
      content: '', status: 'streaming', finishReason: null,
    });
    this.emitMessage(agent, message);

    const effectiveTimeoutMs = typeof def.rules.memberTimeoutSec === 'number' && def.rules.memberTimeoutSec > 0
      ? def.rules.memberTimeoutSec * 1000
      : this.timeoutMs;

    const run = async (sessionId: string | null, isNew: boolean, history: ChatMessage[], truncated: boolean) => {
      let content = '';
      const finishReason = null as string | null;
      let lastEmit = 0;
      let activeSessionId = sessionId;
      let activeTool: string | null = null;
      const call = new AgentCall({
        userId: agent.userId,
        provider: member.provider,
        model: member.model,
        permissionMode: member.permissionMode ?? MEMBER_DEFAULT_PERMISSION_MODE[member.provider],
        cwd: agent.workspacePath,
        sessionId,
        prompt: buildMemberPrompt({ member, def, history, historyTruncated: truncated, isNewSession: isNew, notes }),
        timeoutMs: effectiveTimeoutMs,
        persist: true,
        onSessionId: (sid) => {
          activeSessionId = sid;
          // 立即登記為聊天室成員會話，避免串流期間洩漏至主側邊欄、支援多用戶隔離與「查看過程」回退
          if (!this.isDeletingThread(agent.id, turn.threadId)) {
            multiAgentsDb.registerMemberSession(agent.id, sid, agent.userId);
          }
          this.emitDelta(agent, turn.turnId, message.id, member.id, content, turn.threadId, {
            sessionId: sid,
            toolName: activeTool,
          });
        },
        onToolActivity: (toolName) => {
          if (activeTool === toolName) return;
          activeTool = toolName;
          this.emitDelta(agent, turn.turnId, message.id, member.id, content, turn.threadId, {
            sessionId: activeSessionId ?? undefined,
            toolName,
          });
        },
        onOutput: (text) => {
          content = text;
          const t = Date.now();
          if (t - lastEmit > 150) {
            lastEmit = t;
            this.emitDelta(agent, turn.turnId, message.id, member.id, content, turn.threadId, {
              sessionId: activeSessionId ?? undefined,
              toolName: activeTool,
            });
          }
        },
      }, this.resolveRuntime);
      turn.call = call;
      const result = await call.run();
      turn.call = null;
      return { result, content: result.text || content, finishReason };
    };

    let { result, content, finishReason }: { result: Awaited<ReturnType<AgentCall['run']>>; content: string; finishReason: string | null } = await run(session?.sessionId ?? null, !session, replay.items, replay.truncated);
    // 續接失敗：清除舊串流狀態與 session 重建後重試一次
    let retried = false;
    if (session && result.status === 'failed' && !turn.stopping) {
      retried = true;
      this.emitDelta(agent, turn.turnId, message.id, member.id, '', turn.threadId, { toolName: null });
      const full = replayHistory(multiAgentsDb.listMessagesAfter(agent.id, 0, turn.threadId));
      ({ result, content, finishReason } = await run(null, true, full.items, full.truncated));
    }

    const stopped = turn.stopping && !finishReason;
    if (!finishReason) {
      if (result.status === 'timeout') finishReason = 'timeout';
      else if (stopped || result.status === 'aborted') finishReason = 'stopped';
      else if (result.status === 'failed') finishReason = 'error';
    }
    const isError = finishReason === 'error' || finishReason === 'timeout';
    const finalContent = isError && !content ? (result.error ?? '回覆失敗') : content;
    const finalSessionId = retried ? result.sessionId : (result.sessionId ?? session?.sessionId);
    multiAgentsDb.updateMessage(message.id, {
      content: finalContent,
      status: isError ? 'error' : 'done',
      finishReason,
      author: {
        name: member.name,
        provider: member.provider,
        model: member.model,
        color: member.color,
        ...(finalSessionId ? { sessionId: finalSessionId } : {}),
      },
    });

    // 更新 session：只有拿到 sessionId 才保存；完整成功才推進游標；若成員在回合中已被移除或對話正在刪除則不再寫回
    if (result.sessionId && !this.isDeletingThread(agent.id, turn.threadId)) {
      const succeeded = result.status === 'succeeded';
      multiAgentsDb.upsertMemberSession(agent.id, member.id, {
        provider: member.provider,
        model: member.model,
        sessionId: result.sessionId,
        // 成功時歷史已送達且自己的回覆在 session 內，游標推進到這則；失敗則保留舊游標下次重送
        lastDeliveredSeq: succeeded ? message.seq : (session?.lastDeliveredSeq ?? 0),
        // 成功送達本輪提示後才記為已看過；失敗時保留舊的，下次仍會提示
        seen: succeeded ? seenOf(member, def) : (session?.seen ?? seenOf(member, def)),
      }, turn.threadId);
    }

    const final = multiAgentsDb.getMessage(agent.id, message.id);
    if (final) this.emitMessage(agent, final);
    return final;
  }

  /** 成員被移除時清掉其 session */
  pruneMemberSessions(multiAgentId: string, def: ChatroomDef): void {
    multiAgentsDb.pruneMemberSessions(multiAgentId, def.members.map((m) => m.id));
  }

  private emitMessage(agent: Agent, message: ChatMessage): void {
    this.publish(agent.userId, { type: 'multi-agent-message', multiAgentId: agent.id, threadId: message.threadId ?? 'default', kind: 'upsert', message });
  }

  private emitDelta(
    agent: Agent,
    turnId: string,
    messageId: string,
    memberId: string,
    content: string,
    threadId = 'default',
    meta?: { sessionId?: string; toolName?: string | null },
  ): void {
    this.publish(agent.userId, {
      type: 'multi-agent-message',
      multiAgentId: agent.id,
      threadId,
      kind: 'delta',
      turnId,
      messageId,
      memberId,
      content,
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta?.toolName !== undefined ? { toolName: meta.toolName } : {}),
    });
  }

  private emitTurn(agent: Agent, turnId: string, status: string, threadId = 'default'): void {
    this.publish(agent.userId, { type: 'multi-agent-turn', multiAgentId: agent.id, threadId, turnId, status });
  }
}

export const chatroomDispatcher = new ChatroomDispatcher();
