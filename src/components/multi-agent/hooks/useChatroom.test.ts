import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import ts from 'typescript';

import type { useChatroom } from './useChatroom';

// 執行實際 hook 回呼，控制 HTTP 完成順序；不需要瀏覽器或真實 API。
function harness() {
  const slots: any[] = [];
  let cursor = 0;
  let effectCursor = 0;
  const effectDeps: Array<unknown[] | undefined> = [];
  const requests: Array<(data: unknown) => void> = [];
  let threadsList: Array<{ id: string; title: string; isArchived?: boolean }> = [];
  let createdCount = 0;
  let latestMessage: unknown = null;
  const react = {
    useState(initial: any) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (value: any) => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
    },
    useRef(initial: any) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useCallback(fn: unknown) { return fn; },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = effectCursor++;
      const prev = effectDeps[i];
      const changed = !deps || !prev || deps.length !== prev.length || deps.some((d, idx) => !Object.is(d, prev[idx]));
      if (changed) {
        effectDeps[i] = deps;
        // 僅執行 WS 事件監聽 effect（deps[0] 為 latestMessage），避免測試裡自動觸發 reloadThreads
        if (i === 2) fn();
      }
    },
  };
  const api = { multiAgent: {
    messages: () => new Promise((resolve) => requests.push(resolve)),
    listThreads: async () => ({ threads: threadsList, activeTurns: {} }),
    createThread: async () => {
      const created = { id: createdCount++ === 0 ? 'new-thread' : `new-thread-${createdCount}`, title: '新對話', isArchived: false };
      threadsList = [created, ...threadsList];
      return created;
    },
    deleteThread: async (_id: string, threadId: string, opts?: { force?: boolean }) => {
      if (opts?.force) {
        threadsList = threadsList.filter((t) => t.id !== threadId);
        return { id: threadId, archived: false, deleted: true };
      }
      threadsList = threadsList.map((t) => (t.id === threadId ? { ...t, isArchived: true } : t));
      return { id: threadId, archived: true, deleted: false };
    },
  } };
  const source = readFileSync(new URL('./useChatroom.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { useChatroom?: typeof useChatroom } = {};
  new Function('require', 'exports', js)((name: string) => {
    if (name === 'react') return react;
    if (name.includes('WebSocketContext')) return { useWebSocket: () => ({ latestMessage, isConnected: true }) };
    if (name.includes('utils/api')) return { api };
    if (name.includes('fetchJson')) return { readData: (promise: unknown) => promise };
    throw new Error(`Unexpected import: ${name}`);
  }, exports);
  return {
    requests,
    setThreadsList(next: Array<{ id: string; title: string; isArchived?: boolean }>) { threadsList = next; },
    pushEvent(event: unknown) { latestMessage = event; },
    render() { cursor = 0; effectCursor = 0; return exports.useChatroom!('room'); },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const message = (threadId: string) => ({ id: threadId, threadId, seq: 10 });

test('建立新對話後，舊對話載入回應不得覆蓋訊息', async () => {
  const h = harness();
  h.render().selectThread('old-thread');
  await h.render().createThread();
  h.requests[0]({ messages: [message('old-thread')], activeTurnId: null });
  await tick();
  const chat = h.render();
  assert.equal(chat.selectedThreadId, 'new-thread');
  assert.deepEqual(chat.messages, []);
  assert.equal(chat.loading, false);
});

test('切換對話後，舊對話分頁回應不得合併到新對話', async () => {
  const h = harness();
  h.render().selectThread('old-thread');
  h.requests[0]({ messages: [message('old-thread')], activeTurnId: null });
  await tick();
  const earlier = h.render().loadEarlier();
  h.render().selectThread('other-thread');
  h.requests[2]({ messages: [message('other-thread')], activeTurnId: null });
  await tick();
  h.requests[1]({ messages: [{ ...message('old-thread'), id: 'older', seq: 1 }] });
  await earlier;
  assert.deepEqual(h.render().messages, [message('other-thread')]);
});

test('永久刪除最後一個活躍對話且尚有已歸檔對話時，自動建立新對話而不誤跳入已歸檔對話', async () => {
  const h = harness();
  h.setThreadsList([
    { id: 'active-1', title: '目前活躍', isArchived: false },
    { id: 'arch-1', title: '舊歸檔', isArchived: true },
  ]);
  h.render().selectThread('active-1');
  h.requests.pop()!({ messages: [], activeTurnId: null });
  await tick();

  const deleting = h.render().deleteThread('active-1', { force: true });
  await tick();
  await tick();
  // reloadMessages 為新建立的對話拉取訊息
  h.requests.pop()?.({ messages: [], activeTurnId: null });
  await deleting;

  const chat = h.render();
  assert.equal(chat.selectedThreadId, 'new-thread', '應自動切換至新建立的活躍對話而非已歸檔對話');
});

test('delta 事件會同步更新 author.sessionId 與 activeTools，且跨對話結束時仍清除 activeTools', async () => {
  const h = harness();
  h.render().selectThread('t1');
  h.requests.pop()!({
    messages: [{
      id: 'm1',
      multiAgentId: 'room',
      threadId: 't1',
      turnId: 'turn-1',
      seq: 1,
      authorKind: 'member',
      memberId: 'pm',
      author: { name: 'PM', provider: 'claude', model: 'sonnet' },
      content: '',
      status: 'streaming',
      finishReason: null,
      createdAt: '2026-01-01T00:00:00Z',
    }],
    activeTurnId: 'turn-1',
  });
  await tick();

  // delta 寫入 sessionId 與 toolName
  h.pushEvent({
    type: 'multi-agent-message',
    multiAgentId: 'room',
    threadId: 't1',
    kind: 'delta',
    turnId: 'turn-1',
    messageId: 'm1',
    memberId: 'pm',
    content: '分析中',
    sessionId: 'sid-1',
    toolName: 'Bash',
  });
  h.render();
  let chat = h.render();
  assert.equal(chat.messages[0].author?.sessionId, 'sid-1');
  assert.equal(chat.activeTools.m1, 'Bash');

  // 切換到 t2，此時 t1 的 m1 完成，應仍從 activeTools 中清除 m1
  chat.selectThread('t2');
  h.pushEvent({
    type: 'multi-agent-message',
    multiAgentId: 'room',
    threadId: 't1',
    kind: 'upsert',
    message: {
      id: 'm1',
      multiAgentId: 'room',
      threadId: 't1',
      turnId: 'turn-1',
      seq: 1,
      authorKind: 'member',
      memberId: 'pm',
      author: { name: 'PM', provider: 'claude', model: 'sonnet', sessionId: 'sid-1' },
      content: '完成',
      status: 'done',
      finishReason: null,
      createdAt: '2026-01-01T00:00:00Z',
    },
  });
  h.render();
  chat = h.render();
  assert.equal(chat.activeTools.m1, undefined, '非目前對話的訊息結束時也必須清除 activeTools');
});
