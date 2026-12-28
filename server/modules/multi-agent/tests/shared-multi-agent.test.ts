import assert from 'node:assert/strict';
import test from 'node:test';

import {
  addressedMemberIds,
  defaultChatRules,
  extractDefinitionBlock,
  layerWorkflow,
  resolveMentions,
  splitMentions,
  validateDefinition,
  validateModels,
  type WorkflowDef,
} from '../../../../shared/multiAgent.js';

const node = (id: string, dependsOn: string[] = []) => ({
  id, title: id, instruction: `do ${id}`, provider: 'claude' as const, model: 'sonnet', dependsOn,
});
const wf = (...nodes: ReturnType<typeof node>[]): WorkflowDef => ({ nodes });

test('layerWorkflow: 線性、分叉、匯合', () => {
  assert.deepEqual(layerWorkflow(wf(node('a'), node('b', ['a']), node('c', ['b']))), [['a'], ['b'], ['c']]);
  assert.deepEqual(layerWorkflow(wf(node('a'), node('b', ['a']), node('c', ['a']))), [['a'], ['b', 'c']]);
  assert.deepEqual(layerWorkflow(wf(node('a'), node('b'), node('c', ['a', 'b']))), [['a', 'b'], ['c']]);
});

test('layerWorkflow: 環與缺失依賴回傳 null', () => {
  assert.equal(layerWorkflow(wf(node('a', ['b']), node('b', ['a']))), null);
  assert.equal(layerWorkflow(wf(node('a', ['x']))), null);
});

test('validateDefinition: 工作流', () => {
  assert.deepEqual(validateDefinition('workflow', wf(node('a'), node('b', ['a']))), []);
  assert.match(validateDefinition('workflow', wf(node('a', ['b']), node('b', ['a']))).join(), /環/);
  assert.match(validateDefinition('workflow', wf(node('a', ['x']))).join(), /不存在/);
  assert.match(validateDefinition('workflow', wf(node('a'), node('a'))).join(), /重複/);
  assert.match(validateDefinition('workflow', { nodes: [] }).join(), /節點數/);
  assert.match(validateDefinition('workflow', { nodes: [{ ...node('a'), permissionMode: 'plan', provider: 'codex' }] }).join(), /權限模式/);
});

test('validateDefinition: 聊天室', () => {
  const member = (id: string, name: string) => ({ id, name, persona: '', provider: 'claude' as const, model: 'sonnet' });
  const ok = { members: [member('a', '產品經理'), member('b', '審稿人')], rules: defaultChatRules(2) };
  assert.equal(ok.rules.maxReplyChars, undefined, '新建預設群規不再寫入已移除的 maxReplyChars');
  assert.deepEqual(validateDefinition('chatroom', ok), []);
  assert.deepEqual(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, maxReplyChars: null as unknown as undefined } }), []);
  assert.match(validateDefinition('chatroom', { ...ok, members: [member('a', '所有人')] }).join(), /保留字/);
  assert.match(validateDefinition('chatroom', { ...ok, members: [member('a', 'x'), member('b', 'X')] }).join(), /名稱重複/);
  assert.match(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, maxReplyChars: -1 } }).join(), /最大字數/);
  assert.match(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, maxAiRepliesPerTurn: 1.5 } }).join(), /回覆上限/);
  assert.deepEqual(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, memberTimeoutSec: null } }), []);
  assert.deepEqual(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, memberTimeoutSec: 300 } }), []);
  assert.match(validateDefinition('chatroom', { ...ok, rules: { ...ok.rules, memberTimeoutSec: 5 } }).join(), /超時/);
});

test('validateModels: 清單外與無清單', () => {
  const def = wf(node('a'));
  assert.deepEqual(validateModels('workflow', def, { claude: ['sonnet'] }), []);
  assert.match(validateModels('workflow', def, { claude: ['opus'] }).join(), /不在/);
  assert.match(validateModels('workflow', def, {}).join(), /暫時無法驗證/);
});

test('extractDefinitionBlock: 合法、非法、多個取最後', () => {
  assert.equal(extractDefinitionBlock('no block'), null);
  assert.deepEqual(extractDefinitionBlock('```multi-agent-json\n{"a":1}\n```'), { value: { a: 1 } });
  assert.ok('error' in (extractDefinitionBlock('```multi-agent-json\n{bad}\n```') ?? {}));
  assert.deepEqual(
    extractDefinitionBlock('```multi-agent-json\n{"a":1}\n```\ntext\n```multi-agent-json\n{"a":2}\n```'),
    { value: { a: 2 } },
  );
});

test('resolveMentions', () => {
  const members = [{ id: 'pm', name: '產品經理' }, { id: 'rv', name: '審稿人' }];
  assert.deepEqual(resolveMentions('@產品經理 評估', members, 'all'), ['pm']);
  assert.deepEqual(resolveMentions('@所有人 各自說', members, 'none'), ['pm', 'rv']);
  assert.deepEqual(resolveMentions('沒有提及', members, 'all'), ['pm', 'rv']);
  assert.deepEqual(resolveMentions('沒有提及', members, 'none'), []);
  assert.deepEqual(resolveMentions('@審稿人，@產品經理 看看', members, 'none'), ['pm', 'rv']);
});

test('addressedMemberIds: 只認行首的 @，句中提及不派工', () => {
  const members = [{ id: 'pm', name: '需求主管' }, { id: 'rv', name: '審稿人' }];
  assert.deepEqual(addressedMemberIds('你回 1～3 之後，我分派給 @審稿人', members), []);
  assert.deepEqual(addressedMemberIds('結論：通過。\n@審稿人 請接手', members), ['rv']);
  assert.deepEqual(addressedMemberIds('## 分派\n@審稿人 請接手', members), ['rv']);
  assert.deepEqual(addressedMemberIds('- @審稿人 請接手', members), ['rv']);
  assert.deepEqual(addressedMemberIds('**@審稿人** 請接手', members), ['rv']);
  assert.deepEqual(addressedMemberIds('@審稿人、@需求主管 請接手', members), ['pm', 'rv'], '並列提及依成員順序');
  assert.deepEqual(addressedMemberIds('@審稿人 請看 @需求主管 的報告', members), ['rv'], '同一行後面的提及不派工');
  assert.deepEqual(addressedMemberIds('## 分派 @審稿人', members), [], '標題裡的提及不是行首');
  assert.deepEqual(addressedMemberIds('@使用者 請確認', members), [], '@使用者 不觸發任何成員');
  assert.deepEqual(addressedMemberIds('@所有人 請發言', members), 'all');
  assert.deepEqual(addressedMemberIds('沒有提及', members), []);
});

test('splitMentions: 只標亮已知名稱，email 不標亮', () => {
  const names = ['需求主管', '所有人', '使用者'];
  assert.deepEqual(splitMentions('請 @需求主管 確認', names), [
    { text: '請 ', mention: false }, { text: '@需求主管', mention: true }, { text: ' 確認', mention: false },
  ]);
  assert.deepEqual(splitMentions('來信 a@使用者.com', names), [{ text: '來信 a@使用者.com', mention: false }]);
  assert.deepEqual(splitMentions('純文字', names), [{ text: '純文字', mention: false }]);
  assert.deepEqual(splitMentions('@需求主管', []), [{ text: '@需求主管', mention: false }]);
  assert.deepEqual(splitMentions('**@需求主管** 請確認', names), [
    { text: '**', mention: false }, { text: '@需求主管', mention: true }, { text: '** 請確認', mention: false },
  ]);
});

test('validateDefinition: 人工確認節點', () => {
  const gate = { id: 'g', title: 'g', instruction: 'x', type: 'approval', dependsOn: ['a'] };
  assert.deepEqual(validateDefinition('workflow', { nodes: [node('a'), gate] }), []);
  assert.match(validateDefinition('workflow', { nodes: [node('a'), { ...gate, provider: 'claude', model: 'sonnet' }] }).join(), /不需要/);
  assert.match(validateDefinition('workflow', { nodes: [{ ...gate, type: 'x', dependsOn: [] }] }).join(), /type/);
  assert.deepEqual(validateModels('workflow', { nodes: [node('a'), gate] } as WorkflowDef, { claude: ['sonnet'] }), []);
});
