import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import path from 'node:path';
import { deferred, message, turn } from './plugin-harness.mjs';
import { MIN, DAY, normal, privateChat, setup, official, toolCalls } from './task-fixtures.mjs';

test('运行中取消会中断请求，忽略模拟接口迟到的内容，已取消任务不能借重试复活', async t => {
    let signal;
    const gate = deferred();
    const h = setup(t, { response: (_, __, opts) => { signal = opts.signal; return gate.promise; } });
    await h.cmd('整理 要取消的稿件', normal);
    const active = h.tick();
    await turn();
    await h.cmd('取消 T1', normal);
    assert.equal(signal.aborted, true);
    await active;
    gate.resolve(message('旧请求的迟到内容'));
    await turn();
    await h.cmd('重试 T1', normal);
    assert.match(h.replies.at(-1), /不能重试/);
    assert.equal(h.saved().jobs[0].state, 'cancelled');
    assert.doesNotMatch(JSON.stringify([h.saved(), h.replies, h.out]), /迟到内容/);
});

test('时限耗尽后回收卡死的请求和占用的槽位，失败可手动重试', async t => {
    let signal;
    const gate = deferred();
    const h = setup(t, { response: (_, n, opts) => {
        if (n === 1) { signal = opts.signal; return gate.promise; }
        return message('第二次成功');
    } });
    await h.cmd('整理 超时测试', normal);
    const active = h.tick();
    await turn();
    await h.clock.advance(4 * MIN);
    await active;
    assert.equal(signal.aborted, true);
    assert.equal(h.tasks.work.size, 0);
    assert.equal(h.tasks.get('T1').state, 'failed');
    assert.match(h.replies.at(-1), /超时/);
    await h.cmd('重试 T1', normal);
    await h.tick();
    assert.equal(h.tasks.get('T1').result, '第二次成功');
    gate.resolve(message('第一份晚到'));
    await turn();
    assert.doesNotMatch(JSON.stringify(h.replies), /第一份晚到/);
});

test('接单回执失败或重启时回执未定不会启动付费请求', async t => {
    const h = setup(t);
    await h.cmd('调研 无回执', { reply: async () => false });
    assert.equal(h.tasks.get('T1').state, 'paused');
    const gate = deferred();
    const pending = h.cmd('整理 重启时仍在发回执', { reply: () => gate.promise });
    await turn();
    assert.equal(h.tasks.get('T2').state, 'accepting');
    const s = h.restart();
    gate.resolve(true);
    await pending;
    await s.tick();
    assert.equal(h.calls.length, 0);
    assert.equal(s.get('T2').state, 'paused');
    await s.handle(h.event('继续'), '继续 T2');
    await s.tick();
    assert.equal(h.calls.length, 1);
});

test('中途重启保留已取得的网页与请求次数，旧进程返回时无法覆盖新结果或发消息', async t => {
    let reads = 0;
    const gate = deferred();
    const h = setup(t, { http: { post: async () => { reads++; return { data: { content: '需要保留的公告' } }; } },
        response: (_, n) => n === 1 ? gate.promise : message('读取了保留的材料[S1]') });
    await h.cmd('调研 https://example.com/notice');
    const active = h.tick();
    await turn();
    assert.equal(h.saved().jobs[0].run.fetches, 1);
    assert.equal(h.saved().jobs[0].run.calls, 1);
    const s = h.restart();
    await active;
    await s.tick();
    gate.resolve(message('旧实例不应投递'));
    await turn();
    assert.equal(reads, 1);
    assert.match(JSON.stringify(h.calls[1].messages), /需要保留的公告/);
    assert.equal(s.get('T1').last.calls, 2);
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /读取了保留的材料/);
    assert.doesNotMatch(JSON.stringify([h.replies, h.out, h.saved()]), /旧实例/);
});

test('超时未完成的重启任务不重新花费模型额度，长时间停机的日程只补一次', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    await h.cmd('整理 挂起');
    await h.cmd('每天 12:00 提醒 吃午饭');
    const running = h.tick();
    await turn();
    h.clock.time += 3 * DAY;
    const s = h.restart();
    await running;
    await s.tick();
    gate.resolve(message('迟到'));
    assert.equal(h.calls.length, 1);
    assert.equal(s.get('T1').state, 'failed');
    assert.match(s.get('T1').note, /超时/);
    assert.equal(s.get('T2').runs, 1);
    assert.equal(s.get('T2').due, h.clock.time + 120 * MIN);
    assert.equal(h.out.filter(o => o.body.includes('午饭')).length, 1);
});

test('投递前先落盘，重启遇到发出后没有回执的结果只允许原会话手动查看', async t => {
    const h = setup(t);
    const gate = deferred();
    let count = 0;
    await h.cmd('整理 回执测试', { reply: async () => ++count === 1 ? true : gate.promise });
    const active = h.tick();
    await turn();
    const pending = h.saved().jobs[0];
    assert.equal(pending.delivery, 'sending');
    assert.equal(pending.result, '正常回复');
    const s = h.restart();
    await active;
    gate.resolve(true);
    await s.tick();
    assert.equal(s.get('T1').delivery, 'unsent');
    assert.equal(h.out.length, 0);
    assert.equal(count, 2);
    await s.handle(h.event('手动'), '结果 T1');
    assert.match(h.replies.at(-1), /正常回复/);
    assert.equal(h.calls.length, 1);
});

test('静默期间保留结果，重启后只投递一次，静默时不能新建任务', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    await h.cmd('整理 稍后再发');
    const active = h.tick();
    await turn();
    h.api.conversationListening.mute('12345:group:99999');
    await h.cmd('整理 不应该触发');
    gate.resolve(message('等静默结束再出现'));
    await active;
    assert.equal(h.tasks.jobs.length, 1);
    assert.equal(h.tasks.get('T1').delivery, 'pending');
    assert.equal(h.replies.length, 1);
    const s = h.restart();
    await h.tick(MIN - 1, s);
    assert.equal(h.out.length, 0);
    await h.tick(5001, s);
    await s.tick();
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /等静默结束/);
    assert.equal(h.calls.length, 1);
});

test('发送失败不改投，周期任务暂停，错误内容和凭据不会出现在群里', async t => {
    const h = setup(t);
    let attempts = 0;
    h.bot.pickUser = () => ({ sendMsg: async () => { attempts++; throw Error('PRIVATE error 888888'); } });
    await h.cmd('每分钟 提醒 取件', privateChat);
    await h.tick(MIN);
    assert.equal(h.tasks.get('T1').delivery, 'unsent');
    assert.equal(h.tasks.get('T1').state, 'paused');
    await h.tick(10 * MIN);
    assert.equal(attempts, 1);
    assert.equal(h.out.length, 0);
    await h.cmd('状态 T1', privateChat);
    assert.match(h.replies.at(-1), /未能确认送达/);
    await h.cmd('结果 T1', privateChat);
    assert.match(h.replies.at(-1), /取件/);
    assert.doesNotMatch(JSON.stringify([h.saved(), h.logs, h.replies]), /PRIVATE|888888/);
});

test('对话重置只中止自己的即时工作，不取消别人的任务和明确日程', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    await h.cmd('整理 我的工作');
    await h.cmd('整理 另一人', { user_id: 44444 });
    await h.cmd('提醒 1分钟后 取件');
    const running = h.tick();
    await turn();
    await h.send('#结束对话');
    gate.resolve(message('完成了'));
    await running;
    assert.equal(h.tasks.get('T1').state, 'paused');
    assert.equal(h.tasks.get('T2').state, 'done');
    assert.equal(h.tasks.get('T3').state, 'waiting');
    assert.equal(h.replies.filter(x => x.includes('完成了')).length, 1);
    await h.tick(MIN);
    assert.match(h.out[0].body, /取件/);
});

test('退群通知阻止本人的在途结果和之后的提醒，其他成员不受影响', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    await h.cmd('整理 群内活动');
    await h.cmd('提醒 1分钟后 看公告');
    await h.cmd('提醒 1分钟后 另一人的提醒', { user_id: 44444 });
    const active = h.tick();
    await turn();
    const listener = new h.api.GuaguaGroupNotice();
    await listener.accept(h.event('', { post_type: 'notice', notice_type: 'group_decrease' }));
    gate.resolve(message('离群后不给出'));
    await active;
    assert.equal(h.tasks.get('T1').state, 'paused');
    assert.equal(h.tasks.get('T2').state, 'paused');
    await h.tick(MIN);
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /另一人的提醒/);
    assert.doesNotMatch(JSON.stringify(h.replies), /离群后不给出/);
});

test('官方入口短提醒复用被动消息，长提醒只用原始群路由，重绑不能投递给其他群', async t => {
    const h = setup(t);
    const original = official(h.bot);
    const passive = [];
    original.group = { sendMsg: async body => { passive.push(body); return true; } };
    await h.cmd('提醒 1分钟后 短提醒', original);
    await h.cmd('提醒 2小时后 长提醒', original);
    await h.cmd('提醒 3小时后 禁止跨群', original);
    await h.tick(MIN);
    assert.equal(passive.length, 1);
    assert.match(passive[0], /短提醒/);
    await h.tick(119 * MIN);
    assert.equal(h.out.length, 1);
    assert.equal(h.out[0].id, original.qqbot.groupId);
    original.bot.mappedGroup = () => 77777;
    await h.tick(60 * MIN);
    assert.equal(h.tasks.get('T3').state, 'paused');
    assert.equal(h.out.length, 1);
});

test('官方用户绑定改变后旧任务在模型返回处终止，OpenID 和 NapCat 之间不自动切换', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    const qq = official(h.bot, false);
    await h.cmd('整理 此人的计划', qq);
    const active = h.tick();
    await turn();
    qq.bot.mappedUser = () => 33333;
    gate.resolve(message('不应发给新绑定'));
    await active;
    assert.equal(h.tasks.get('T1').state, 'paused');
    assert.equal(h.out.length, 0);
    assert.doesNotMatch(JSON.stringify(h.replies), /不应发给新绑定/);
    await h.cmd('状态 T1');
    assert.match(h.replies.at(-1), /没有你的/);
});

test('重启后等原机器人重新上线，请求失败不切换到同号群的另一个机器人', async t => {
    const h = setup(t);
    await h.cmd('提醒 2分钟后 去上课');
    h.api.memory.bots.clear();
    let active;
    const s = h.restart({ lookupBot: () => active });
    await h.tick(3 * MIN, s);
    assert.equal(s.get('T1').runs, 0);
    active = official(h.bot).bot;
    await h.tick(5000, s);
    assert.equal(h.out.length, 0);
    active = h.bot;
    await h.tick(5000, s);
    assert.equal(h.out.length, 1);
    assert.equal(h.out[0].id, '99999');
});

test('任务保存文件被外部替换后拒绝覆盖，损坏的完整行阻止启动并保留原文', async t => {
    const h = setup(t);
    await h.cmd('提醒 1分钟后 测试');
    const file = h.tasks.store.file;
    const changed = fs.readFileSync(file, 'utf8') + '{"broken":1}\n';
    fs.writeFileSync(file, changed);
    await h.cmd('整理 不允许覆盖');
    assert.equal(h.tasks.store.blocked, true);
    const s = h.restart();
    assert.equal(s.store.blocked, true);
    await h.tick(MIN, s);
    assert.equal(h.out.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), changed);
    assert.equal(h.calls.length, 0);
});

test('模拟进程中断残留半行，启动保留备份，从最后完整记录恢复', async t => {
    const h = setup(t);
    await h.cmd('提醒 1分钟后 可靠恢复');
    const file = h.tasks.store.file;
    fs.appendFileSync(file, '{"seq":3,"job":{"id":"T1"');
    const s = h.restart();
    assert.equal(Boolean(s.store.blocked), false);
    assert.match(fs.readFileSync(file + '.bak', 'utf8'), /"seq":3,"job":\{"id":"T1"$/);
    await h.tick(MIN, s);
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /可靠恢复/);
    assert.equal(h.saved().jobs[0].delivery, 'sent');
});

test('磁盘不可写时不声称已受理，不启动请求，已有的记忆文件不受影响', async t => {
    const h = setup(t);
    const profile = path.join(h.root, 'member-profile.json');
    const before = fs.readFileSync(profile, 'utf8');
    h.tasks.store.file = path.join(h.root, 'missing', 'tasks.jsonl');
    await h.cmd('整理 试写');
    await h.tick();
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.calls.length, 0);
    assert.match(h.replies.at(-1), /无法写入/);
    assert.equal(fs.readFileSync(profile, 'utf8'), before);
});

test('日常合并与过期清理后任务编号不复用，删除记录不留在当前文件', async t => {
    const h = setup(t);
    await h.cmd('整理 有效期测试');
    await h.tick();
    await h.cmd('提醒 30天后 远期任务');
    h.tasks.store.rows = 512;
    await h.cmd('整理 合并前后');
    await h.tick();
    assert.equal(h.saved().jobs.length, 3);
    assert.ok(fs.existsSync(h.tasks.store.file + '.bak'));
    await h.cmd('删除 T3');
    assert.doesNotMatch(fs.readFileSync(h.tasks.store.file, 'utf8'), /合并前后/);
    await h.tick(8 * DAY);
    assert.deepEqual(h.saved().jobs.map(j => j.id), ['T2']);
    await h.cmd('整理 下一个');
    assert.equal(h.tasks.get('T4').state, 'waiting');
});

test('NapCat 名单暂时不可用且发言依据已过期时不消耗额度，重新核实后自动继续', async t => {
    let confirmed = false;
    const h = setup(t);
    const pick = h.bot.pickGroup;
    h.bot.pickGroup = id => {
        const group = pick(id);
        if (!confirmed) group.getMemberMap = async () => { throw Error('offline'); };
        return group;
    };
    await h.cmd('每小时 整理 本轮清单', normal);
    await h.tick(60 * MIN);
    assert.equal(h.calls.length, 0);
    assert.equal(h.out.length, 0);
    assert.equal(h.saved().jobs[0].waitingForRoster, true);
    await h.cmd('整理 其他群正常运行', { ...normal, group_id: 88888 });
    assert.equal(h.tasks.jobs.length, 2);
    await h.tick();
    assert.equal(h.calls.length, 1);
    confirmed = true;
    await h.tick(MIN);
    assert.equal(h.calls.length, 2);
    assert.equal(h.tasks.get('T1').waitingForRoster, undefined);
    assert.equal(h.out.length, 1);
});

test('不能借重置或退群通知把待确认提案变成可直接恢复的工作', async t => {
    const h = setup(t);
    const raw = '帮我后台调研油菜花';
    await h.tasks.offer(h.event(raw), raw, { kind: 'research', subject: '油菜花' });
    await h.send('#结束对话');
    assert.equal(h.tasks.get('T1').state, 'draft');
    const notices = new h.api.GuaguaGroupNotice();
    await notices.accept(h.event('', { post_type: 'notice', notice_type: 'group_decrease' }));
    assert.equal(h.tasks.get('T1').state, 'cancelled');
    await h.tick();
    assert.equal(h.calls.length, 0);
});

test('完整但缺少中间步骤的任务日志不会回到旧记录重复执行，普通聊天仍可用', async t => {
    const h = setup(t);
    await h.cmd('整理 不要重新执行');
    await h.tick();
    const file = h.tasks.store.file;
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.splice(2, 1);
    fs.writeFileSync(file, lines.join('\n'));
    const s = h.restart();
    assert.equal(s.store.blocked, true);
    await s.tick();
    assert.equal(h.calls.length, 1);
    await s.handle(h.event('查询'), '列表');
    assert.match(h.replies.at(-1), /文件异常/);
    await h.send('#呱瓜 继续聊天');
    assert.equal(h.calls.length, 2);
    assert.match(JSON.stringify(h.replies.at(-1)), /正常回复/);
});

test('兼容旧版任务快照和在途调研，沿用网页材料、原计数、确认权限及待执行日程', async t => {
    let reads = 0;
    const h = setup(t, { response: () => message('沿用旧资料交付[S1]'),
        http: { post: async () => { reads++; throw Error('不应重复读页'); } } });
    const now = h.clock.time;
    const owner = { bot: '12345', uid: '33333', group: '', rawGroup: '', rawUser: '', master: true };
    const link = 'https://example.org/preexisting';
    const job = { owner, created: now - 5000, updated: now - 1000, due: now, runs: 0, failures: 0 };
    const spec = { text: '查阅原文 ' + link, at: now, kind: 'research', every: 0, label: '' };
    const run = {
        started: now - 3000, deadline: now + 60000, calls: 1, tools: 1, searches: 0, fetches: 1,
        input: 1300, output: 119, material: [{ url: link, id: 'S1', excerpt: '之前读过的正文', partial: false }],
        sources: [{ url: link, id: 'S1', read: true, partial: false }], seen: [], webChars: 230
    };
    const legacy = { version: 1, seq: 9, next: 4, rates: {}, receipts: {}, jobs: [
        { ...job, id: 'T1', state: 'running', stage: '比对资料', spec, run },
        { ...job, id: 'T2', state: 'draft', spec: { ...spec, kind: 'write', text: '待确认内容' } },
        { ...job, id: 'T3', state: 'waiting', due: now + MIN, spec: { ...spec, at: now + MIN, kind: 'reminder', text: '旧日程', label: '1分钟后' } }
    ] };
    h.tasks.dispose();
    h.api.memory.registerBot(h.bot);
    fs.writeFileSync(h.tasks.store.file, JSON.stringify(legacy) + '\n');
    const service = h.restart();
    assert.equal(service.constructor.revision, 'tasks-4');
    assert.deepEqual(service.store.data, legacy);
    await service.tick();
    assert.match(h.calls[0].messages[1].content, /之前读过的正文/);
    assert.equal(service.get('T1').state, 'done');
    assert.equal(service.get('T1').last.calls, 2);
    assert.equal(service.get('T1').last.input, 1300);
    assert.equal(service.get('T2').state, 'draft');
    assert.equal(service.get('T3').state, 'waiting');
    await service.handle(h.event('其他人的确认', { user_id: 44444, group_id: null }), '确认 T2');
    assert.equal(service.get('T2').state, 'draft');
    await h.tick(MIN, service);
    assert.equal(reads, 0);
    assert.equal(h.out.length, 2);
    assert.match(h.out[1].body, /旧日程/);
    assert.equal(h.saved().jobs[1].state, 'draft');
    assert.equal(h.saved().version, 1);
});
