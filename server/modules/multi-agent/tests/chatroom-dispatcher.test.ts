import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, multiAgentsDb } from '@/modules/database/index.js';
import { agentCallTiming } from '@/modules/multi-agent/services/agent-call.js';
import { ChatroomDispatcher, needsNewSession, settingNotes } from '@/modules/multi-agent/services/chatroom-dispatcher.js';

import { defaultChatRules, type ChatMember, type ChatroomDef } from '../../../../shared/multiAgent.js';

import { createMockRuntime, say, tick, type Script } from './mock-runtime.js';

async function withDb(run: () => Promise<void>) {
  const previous = process.env.DATABASE_PATH;
  const dir = await mkdtemp(path.join(tmpdir(), 'chatroom-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(dir, 'auth.db');
  await initializeDatabase();
  try { await run(); } finally {
    closeConnection();
    if (previous === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

const member = (id: string, name: string, extra: Partial<ChatMember> = {}): ChatMember =>
  ({ id, name, persona: `${name} persona`, provider: 'claude', model: 'sonnet', ...extra });

function setup(def: ChatroomDef, script: Script, timeoutMs?: number) {
  const mock = createMockRuntime(script);
  const dispatcher = new ChatroomDispatcher({ resolveRuntime: () => mock.runtime, publish: () => {}, timeoutMs });
  const created = multiAgentsDb.create(1, { kind: 'chatroom', name: 'room', workspacePath: '/tmp' });
  const agent = () => ({ ...multiAgentsDb.getById(created.id)! });
  multiAgentsDb.setDefinition(1, created.id, def);
  return { mock, dispatcher, agent, id: created.id };
}

const replies = (id: string) => multiAgentsDb.listMessages(id).filter((m) => m.authorKind !== 'user');
const twoMembers = (rules = {}) => ({ members: [member('pm', '產品經理'), member('rv', '審稿人')], rules: { ...defaultChatRules(2), ...rules } });

test('@ 單一角色只有該成員回覆；@所有人 依序回覆', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers(), async (ctx) => say(ctx.prompt.match(/以「(.+?)」/)![1])(ctx));
    dispatcher.send(agent(), '@產品經理 評估');
    await dispatcher.idle(id);
    assert.deepEqual(replies(id).map((m) => m.content), ['產品經理']);
    dispatcher.send(agent(), '@所有人 說說');
    await dispatcher.idle(id);
    assert.deepEqual(replies(id).map((m) => m.content), ['產品經理', '產品經理', '審稿人']);
    assert.equal(mock.calls[0].options.permissionMode, 'default', 'Claude 成員預設走 provider default 權限模式，避免靜默提權');
  });
});

test('忙碌時排隊，依序處理；取消排隊訊息不觸發回覆', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers({ unmentionedBehavior: 'all' }), say('ok', 30));
    dispatcher.send(agent(), '@產品經理 一');
    const second = dispatcher.send(agent(), '@審稿人 二');
    const third = dispatcher.send(agent(), '@審稿人 三');
    assert.equal(multiAgentsDb.getMessage(id, second.id)?.status, 'queued');
    assert.equal(multiAgentsDb.deleteQueuedMessage(id, third.id), true);
    await dispatcher.idle(id);
    assert.equal(mock.calls.length, 2);
    assert.equal(mock.maxConcurrent, 1, '同聊天室不並行');
    const order = multiAgentsDb.listMessages(id).map((m) => `${m.authorKind}:${m.content}`);
    assert.deepEqual(order, ['user:@產品經理 一', 'member:ok', 'user:@審稿人 二', 'member:ok']);
  });
});

test('成員回覆不按字數硬截斷，完整保留輸出並沿用 session', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers({ maxReplyChars: 5 }), say('一二三四五六七八'));
    dispatcher.send(agent(), '@產品經理 長一點');
    await dispatcher.idle(id);
    const [reply] = replies(id);
    assert.equal(reply.content, '一二三四五六七八');
    assert.equal(reply.finishReason, null);
    dispatcher.send(agent(), '@產品經理 再來');
    await dispatcher.idle(id);
    assert.equal(mock.calls[1].options.sessionId, 's1');
  });
});

test('AI 互相 @ 受上限限制並插入系統訊息；關閉時不觸發', async () => {
  await withDb(async () => {
    const ping: Script = async (ctx) => say(ctx.prompt.includes('以「產品經理」') ? '@審稿人 你看' : '@產品經理 你看')(ctx);
    const on = setup(twoMembers({ allowAiMentions: true, maxAiRepliesPerTurn: 3 }), ping);
    on.dispatcher.send(on.agent(), '@產品經理 開始');
    await on.dispatcher.idle(on.id);
    const r = replies(on.id);
    assert.equal(r.filter((m) => m.authorKind === 'member').length, 3);
    assert.equal(r.at(-1)?.content, '已達本輪發言上限');

    const off = setup(twoMembers({ allowAiMentions: false }), ping);
    off.dispatcher.send(off.agent(), '@產品經理 開始');
    await off.dispatcher.idle(off.id);
    assert.equal(replies(off.id).length, 1);
  });
});

test('成員句中提及其他成員不派工，行首 @ 才派工', async () => {
  await withDb(async () => {
    // 主管：還在等使用者拍板，句中提到審稿人 → 審稿人不該開工
    const waiting = setup(twoMembers({ allowAiMentions: true }), async (ctx) => say(
      ctx.prompt.includes('以「產品經理」') ? '你回 1～3 之後，我分派給 @審稿人。' : '審稿人已接手',
    )(ctx));
    waiting.dispatcher.send(waiting.agent(), '@產品經理 評估');
    await waiting.dispatcher.idle(waiting.id);
    assert.deepEqual(replies(waiting.id).map((m) => m.content), ['你回 1～3 之後，我分派給 @審稿人。']);

    // 換成行首 @ → 審稿人接手
    const dispatching = setup(twoMembers({ allowAiMentions: true }), async (ctx) => say(
      ctx.prompt.includes('以「產品經理」') ? '結論：通過。\n@審稿人 請接手' : '審稿人已接手',
    )(ctx));
    dispatching.dispatcher.send(dispatching.agent(), '@產品經理 評估');
    await dispatching.dispatcher.idle(dispatching.id);
    assert.deepEqual(replies(dispatching.id).map((m) => m.content), ['結論：通過。\n@審稿人 請接手', '審稿人已接手']);
  });
});

test('停止本輪：目前回覆中止、待發言成員不再回覆；舊 turnId 停止無副作用', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers(), say('慢慢說', 2000));
    dispatcher.send(agent(), '@所有人 討論');
    await tick(20);
    const turnId = multiAgentsDb.getActiveTurn(id)!.id;
    assert.equal(await dispatcher.stop(id, turnId), true);
    await dispatcher.idle(id);
    assert.equal(mock.calls.length, 1);
    assert.equal(replies(id)[0].finishReason, 'stopped');
    assert.equal(await dispatcher.stop(id, turnId), false);
  });
});

test('超時取消並計入上限：預設不超時，rules.memberTimeoutSec 可設定超時', async () => {
  await withDb(async () => {
    agentCallTiming.tickMs = 5;
    try {
      // 1. 預設（未設 memberTimeoutSec 且未傳建構器 timeoutMs）不應觸發超時
      const noTimeout = setup(twoMembers({ maxAiRepliesPerTurn: 1 }), say('slow-ok', 35));
      noTimeout.dispatcher.send(noTimeout.agent(), '@產品經理 慢慢做');
      await noTimeout.dispatcher.idle(noTimeout.id);
      assert.equal(replies(noTimeout.id)[0].content, 'slow-ok');
      assert.equal(replies(noTimeout.id)[0].finishReason, null);

      // 2. rules.memberTimeoutSec 生效
      const withRule = setup(twoMembers({ maxAiRepliesPerTurn: 1, memberTimeoutSec: 0.03 }), async ({ aborted }) => {
        while (!aborted()) await tick(2);
      });
      withRule.dispatcher.send(withRule.agent(), '@所有人 想很久');
      await withRule.dispatcher.idle(withRule.id);
      const r = replies(withRule.id);
      assert.equal(r[0].finishReason, 'timeout');
      assert.equal(r[0].status, 'error');
      assert.equal(r.filter((m) => m.authorKind === 'member').length, 1);
    } finally {
      agentCallTiming.tickMs = 1000;
    }
  });
});

test('多段輸出合併保留，成員 sessionId 串流期間即登記，且工具事件推送給前端', async () => {
  await withDb(async () => {
    const events: any[] = [];
    const ownerDuringStream: Array<ReturnType<typeof multiAgentsDb.getMultiAgentSessionOwner>> = [];
    const mock = createMockRuntime(async ({ writer, sessionId }) => {
      writer.send({ kind: 'text', role: 'assistant', content: '第一段分析', sessionId });
      ownerDuringStream.push(multiAgentsDb.getMultiAgentSessionOwner(sessionId));
      writer.send({ kind: 'tool_use', id: 't1', toolName: 'Bash', sessionId });
      writer.send({ kind: 'tool_result', id: 't1', content: 'ok', sessionId });
      writer.send({ kind: 'text', role: 'assistant', content: '第二段結論', sessionId });
      writer.send({ kind: 'complete', exitCode: 0, sessionId });
    });
    const dispatcher = new ChatroomDispatcher({
      resolveRuntime: () => mock.runtime,
      publish: (_userId, event) => events.push(event),
    });
    const created = multiAgentsDb.create(1, { kind: 'chatroom', name: 'room', workspacePath: '/tmp' });
    multiAgentsDb.setDefinition(1, created.id, twoMembers());
    dispatcher.send({ ...multiAgentsDb.getById(created.id)! }, '@產品經理 看一下');
    await dispatcher.idle(created.id);
    assert.equal(ownerDuringStream[0]?.role, 'member', '串流期間即應登記至 multi_agent_sessions');
    assert.equal(ownerDuringStream[0]?.multiAgentId, created.id);
    const [reply] = replies(created.id);
    assert.equal(reply.content, '第一段分析\n\n第二段結論');
    assert.equal(reply.author?.sessionId, 's1');
    assert.ok(events.some((e) => e.type === 'multi-agent-message' && e.kind === 'delta' && e.toolName === 'Bash'));
  });
});

test('續接失敗重試會重置前端串流與工具狀態，且重試未取得新 sessionId 時不回落至失效 sessionId', async () => {
  await withDb(async () => {
    const events: any[] = [];
    let attempt = 0;
    const mock = createMockRuntime(async (ctx) => {
      attempt += 1;
      if (attempt === 1) {
        await say('first')(ctx);
        return;
      }
      if (attempt === 2) {
        ctx.writer.send({ kind: 'tool_use', id: 't1', toolName: 'Bash', sessionId: ctx.sessionId });
        ctx.writer.send({ kind: 'error', content: 'resume failed', sessionId: ctx.sessionId });
        return;
      }
      throw new Error('retry failed before session');
    });
    const rawStart = mock.runtime.start.bind(mock.runtime);
    const runtimeNoSidOnRetry = {
      ...mock.runtime,
      start: async (prompt: string, options: any, writer: any) => {
        if (attempt === 2) throw new Error('retry failed before session');
        return rawStart(prompt, options, writer);
      },
    };
    const dispatcher = new ChatroomDispatcher({
      resolveRuntime: () => runtimeNoSidOnRetry,
      publish: (_userId, event) => events.push(event),
    });
    const created = multiAgentsDb.create(1, { kind: 'chatroom', name: 'room', workspacePath: '/tmp' });
    multiAgentsDb.setDefinition(1, created.id, { members: [member('pm', '產品經理')], rules: defaultChatRules(1) });
    dispatcher.send({ ...multiAgentsDb.getById(created.id)! }, '第一句');
    await dispatcher.idle(created.id);
    events.length = 0;

    dispatcher.send({ ...multiAgentsDb.getById(created.id)! }, '第二句');
    await dispatcher.idle(created.id);
    assert.ok(
      events.some((e) => e.type === 'multi-agent-message' && e.kind === 'delta' && e.content === '' && e.toolName === null),
      '重試前應發送重置 delta 清除舊工具與部分文字',
    );
    const secondReply = replies(created.id).at(-1)!;
    assert.equal(secondReply.status, 'error');
    assert.equal(secondReply.author?.sessionId, undefined, '重試失敗未取得新 sessionId 時不得保留失效的舊 sessionId');
  });
});

test('重建 session 後保留舊 session 的 multi_agent_sessions 登記，刪除對話時一併回收所有歷史 session', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id } = setup(
      { members: [member('pm', '產品經理')], rules: defaultChatRules(1) },
      say('ok'),
    );
    const thread = multiAgentsDb.createThread(id, 'rebuild-thread');
    dispatcher.send(agent(), '第一句', thread.id);
    await dispatcher.idle(id);
    const s1 = multiAgentsDb.getMemberSessions(id, thread.id).pm?.sessionId!;
    assert.ok(s1);

    // 切換 provider 觸發 session 重建
    const def = agent().definition as ChatroomDef;
    multiAgentsDb.setDefinition(1, id, { ...def, members: [{ ...def.members[0], provider: 'codex', model: 'gpt-5' }] });
    dispatcher.send(agent(), '第二句', thread.id);
    await dispatcher.idle(id);
    const s2 = multiAgentsDb.getMemberSessions(id, thread.id).pm?.sessionId!;
    assert.ok(s2 && s2 !== s1);

    assert.equal(multiAgentsDb.getMultiAgentSessionOwner(s1)?.role, 'member', '舊 session 仍受 multi_agent_sessions 保護不洩漏回側邊欄');
    assert.equal(multiAgentsDb.getMultiAgentSessionOwner(s2)?.role, 'member');

    const del = multiAgentsDb.deleteThread(id, thread.id);
    assert.equal(del.deleted, true);
    assert.ok(del.sessionIds.includes(s1) && del.sessionIds.includes(s2), 'deleteThread 應回收全部歷史 sessionId');
    assert.equal(multiAgentsDb.getMultiAgentSessionOwner(s1), null);
    assert.equal(multiAgentsDb.getMultiAgentSessionOwner(s2), null);
  });
});

test('session 規則：改人設沿用 session 並附說明；換 provider 重建；續接失敗重建重試', async () => {
  await withDb(async () => {
    let failResume = false;
    const { dispatcher, agent, id, mock } = setup({ members: [member('pm', '產品經理')], rules: defaultChatRules(1) }, async (ctx) => {
      if (failResume && ctx.options.sessionId) {
        ctx.writer.send({ kind: 'error', content: 'resume failed', sessionId: ctx.sessionId });
        return;
      }
      await say('ok')(ctx);
    });
    dispatcher.send(agent(), '第一句');
    await dispatcher.idle(id);

    const before = agent().definition as ChatroomDef;
    const after: ChatroomDef = { ...before, members: [{ ...before.members[0], persona: '新人設' }] };
    multiAgentsDb.setDefinition(1, id, after);
    dispatcher.send(agent(), '第二句');
    await dispatcher.idle(id);
    assert.equal(mock.calls[1].options.sessionId, 's1');
    assert.match(mock.calls[1].prompt, /人設已更新為：新人設/);
    assert.doesNotMatch(mock.calls[1].prompt, /第一句/, '續接只送增量');
    assert.match(mock.calls[1].prompt, /第二句/);

    failResume = true;
    dispatcher.send(agent(), '第三句');
    await dispatcher.idle(id);
    assert.equal(mock.calls[2].options.sessionId, 's1');
    assert.equal(mock.calls[3].options.sessionId, null, '續接失敗後重建');
    assert.match(mock.calls[3].prompt, /第一句[\s\S]*第三句/, '重建時重播紀錄');
  });
});

test('needsNewSession 依 provider 與 resumeAcrossModels', () => {
  const s = { provider: 'claude' as const, model: 'sonnet', sessionId: 'x', lastDeliveredSeq: 0 };
  assert.equal(needsNewSession(undefined, member('a', 'a')), true);
  assert.equal(needsNewSession(s, member('a', 'a')), false);
  assert.equal(needsNewSession(s, member('a', 'a', { model: 'opus' })), false, 'Claude 可跨模型續接');
  assert.equal(needsNewSession(s, member('a', 'a', { provider: 'codex', model: 'gpt' })), true);
  assert.equal(needsNewSession({ ...s, provider: 'codex', model: 'a' }, member('a', 'a', { provider: 'codex', model: 'b' })), true);
});

test('settingNotes：依目前定義比對，改回原值不提示', () => {
  const def: ChatroomDef = { members: [member('pm', '產品經理')], rules: defaultChatRules(1) };
  const seen = { name: '產品經理', persona: '產品經理 persona', rulesText: '', maxReplyChars: 800, allowAiMentions: false };
  const session = { provider: 'claude' as const, model: 'sonnet', sessionId: 'x', lastDeliveredSeq: 0, seen };
  assert.deepEqual(settingNotes(session, def.members[0], def), []);
  const changed: ChatroomDef = { ...def, rules: { ...def.rules, allowAiMentions: true } };
  assert.deepEqual(settingNotes(session, def.members[0], changed), ['現在可以 @ 其他成員請其接話']);
});


test('刪除前停止並等待，不派發排隊訊息', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers(), say('ok', 300));
    dispatcher.send(agent(), '@產品經理 first');
    dispatcher.send(agent(), '@產品經理 second');
    await dispatcher.stopAndWait(id);
    const busyAfterStop = dispatcher.isBusy(id);
    const callsAfterStop = mock.calls.length;
    multiAgentsDb.delete(1, id);
    await dispatcher.idle(id);
    assert.equal(busyAfterStop, false);
    assert.equal(callsAfterStop, 1);
    assert.deepEqual(multiAgentsDb.listMessages(id), []);
  });
});

test('群規文字被清空時提示「群規已清除」', () => {
  const def: ChatroomDef = { members: [member('pm', '產品經理')], rules: { ...defaultChatRules(1), text: '' } };
  const seen = { name: '產品經理', persona: '產品經理 persona', rulesText: '只能用英文', maxReplyChars: 800, allowAiMentions: false };
  const session = { provider: 'claude' as const, model: 'sonnet', sessionId: 'x', lastDeliveredSeq: 0, seen };
  assert.deepEqual(settingNotes(session, def.members[0], def), ['群規已清除']);
});

test('標記刪除中時拒絕新訊息，且回合中移除成員後發言結束不會把已刪除成員寫回 member_sessions', async () => {
  await withDb(async () => {
    let finishSpeak: (() => void) | null = null;
    const { dispatcher, agent, id } = setup(twoMembers(), async ({ writer, sessionId }) => {
      await new Promise<void>((resolve) => { finishSpeak = resolve; });
      writer.send({ kind: 'text', role: 'assistant', content: 'done', sessionId });
      writer.send({ kind: 'complete', exitCode: 0, sessionId });
    });

    dispatcher.send(agent(), '@審稿人 請看');
    await tick(15);

    // 回合進行中從定義裡移除「審稿人 (rv)」
    const nextDef: ChatroomDef = { members: [member('pm', '產品經理')], rules: defaultChatRules(1) };
    multiAgentsDb.setDefinition(1, id, nextDef);
    dispatcher.pruneMemberSessions(id, nextDef);

    finishSpeak!();
    await dispatcher.idle(id);
    assert.equal(multiAgentsDb.getMemberSessions(id).rv, undefined, '已從定義移除的成員不可殘留 session');

    dispatcher.markDeleting(id);
    assert.equal(dispatcher.isDeleting(id), true);
    assert.throws(() => dispatcher.send(agent(), '@產品經理 再發一則'), /deleting/i);
    dispatcher.clearDeleting(id);
  });
});

test('同一聊天室配置下可開啟多個獨立對話，並行執行且訊息與成員 session 互不干擾', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(
      twoMembers(),
      async (ctx) => say(ctx.prompt.includes('話題 A') ? 'A-REPLY' : 'B-REPLY', 40)(ctx),
    );
    const threadB = multiAgentsDb.createThread(id);
    dispatcher.send(agent(), '@產品經理 話題 A', 'default');
    dispatcher.send(agent(), '@產品經理 話題 B', threadB.id);
    await dispatcher.idle(id);

    assert.equal(mock.maxConcurrent, 2, '兩個對話可並行執行');
    const msgsA = multiAgentsDb.listMessages(id, { threadId: 'default' });
    const msgsB = multiAgentsDb.listMessages(id, { threadId: threadB.id });
    assert.deepEqual(msgsA.map((m) => m.content), ['@產品經理 話題 A', 'A-REPLY']);
    assert.deepEqual(msgsB.map((m) => m.content), ['@產品經理 話題 B', 'B-REPLY']);
    assert.notEqual(
      multiAgentsDb.getMemberSessions(id, 'default').pm?.sessionId,
      multiAgentsDb.getMemberSessions(id, threadB.id).pm?.sessionId,
      '不同對話各自持有獨立的成員 sessionId',
    );
    const threads = multiAgentsDb.listThreads(id);
    assert.equal(threads.length, 2);
  });
});


test('超長回覆仍傳遞本輪要求與截短的成員輸出，儲存內容維持完整', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers(), async (ctx) => {
      await say(ctx.prompt.includes('以「產品經理」') ? 'REPORT-BEGIN' + 'x'.repeat(35_000) : 'reviewed')(ctx);
    });
    dispatcher.send(agent(), '@所有人 REVIEW-REQUEST please review the report');
    await dispatcher.idle(id);
    assert.equal(mock.calls.length, 2);
    assert.ok(mock.calls[1].prompt.includes('REVIEW-REQUEST') && mock.calls[1].prompt.includes('REPORT-BEGIN'),
      '下一位成員必須收到使用者要求與前一位的報告');
    assert.ok(mock.calls[1].prompt.length < 31_000, '單則超過 30,000 字的回覆於重放時應被截斷');
    assert.equal(replies(id)[0].content.length, 35_012);
  });
});

test('超過三十筆歸檔對話後仍可列出所有活躍與歸檔對話', async () => {
  await withDb(async () => {
    const { id } = setup(twoMembers(), say('ok'));
    const active = multiAgentsDb.createThread(id, 'active');
    for (let i = 0; i < 30; i++) {
      const thread = multiAgentsDb.createThread(id, 'archived-' + i);
      multiAgentsDb.archiveThread(id, thread.id, true);
    }
    const threads = multiAgentsDb.listThreads(id);
    assert.ok(threads.some((t) => t.id === active.id));
    assert.equal(threads.length, 31);
    assert.equal(threads.filter((t) => t.isArchived).length, 30);
  });
});

test('setMemberSessions 更新 default 不誤刪子對話的 multi_agent_sessions 記錄；deletingThread 期間拒絕該對話新訊息；單則長訊息享有完整預算', async () => {
  await withDb(async () => {
    const { dispatcher, agent, id, mock } = setup(twoMembers(), say('ok'));
    const sub = multiAgentsDb.createThread(id, 'sub');
    multiAgentsDb.upsertMemberSession(id, 'pm', { provider: 'claude', model: 'sonnet', sessionId: 'sub-pm-sid', lastDeliveredSeq: 1 }, sub.id);
    multiAgentsDb.setMemberSessions(id, { pm: { provider: 'claude', model: 'sonnet', sessionId: 'def-pm-sid', lastDeliveredSeq: 1 } }, 'default');
    assert.equal(multiAgentsDb.getMultiAgentSessionOwner('sub-pm-sid')?.userId, 1, 'default 更新不得誤刪子對話的 session 排除索引');

    dispatcher.markDeletingThread(id, sub.id);
    assert.equal(dispatcher.isDeletingThread(id, sub.id), true);
    assert.throws(() => dispatcher.send(agent(), 'blocked', sub.id), /deleting/i);
    dispatcher.clearDeletingThread(id, sub.id);

    // 單則 15,000 字使用者要求且無其他歷史訊息時，不應被腰斬在 10,000 字
    const longQuestion = '@產品經理 ' + 'Q'.repeat(15_000) + '-TAIL';
    dispatcher.send(agent(), longQuestion, sub.id);
    await dispatcher.idle(id);
    assert.ok(mock.calls.at(-1)?.prompt.includes('-TAIL'), '無其他歷史擠占時應保留完整 15,000 字提問');
  });
});
