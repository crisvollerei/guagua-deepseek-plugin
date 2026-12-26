import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, message, turn } from './plugin-harness.mjs';
import { DAY, MIN, normal, official, privateChat, setup, toolCalls } from './task-fixtures.mjs';

test('指令立即受理，工作期间允许普通聊天和查进度，执行上下文与聊历史分离', async t => {
    const gate = deferred();
    const h = setup(t, { response: (_, n) => n === 1 ? gate.promise : message('聊天照常') });
    const scope = '12345:group:99999';
    h.api.memory.store.appendHistory(scope, [{ role: 'user', content: '只能留在群里的一段话' }], 8);
    assert.equal(await h.send('#呱瓜 后台 拟定秘密代号的活动计划'), 'taskCmd');
    assert.equal(h.replies.length, 1);
    assert.match(h.replies[0], /T1.*已受理/);
    assert.equal(h.calls.length, 0);
    const running = h.tick();
    await turn();
    assert.equal(h.tasks.get('T1').state, 'running');
    assert.doesNotMatch(JSON.stringify(h.calls[0]), /只能留在群里|33333|99999|member_profile_query|chat_history_lookup/);
    assert.equal(await h.cmd('进度 T1'), 'taskCmd');
    assert.match(h.replies.at(-1), /执行中[\s\S]*模型 1 次/);
    assert.equal(await h.send('#呱瓜 随便聊聊'), 'chat');
    assert.match(JSON.stringify(h.replies), /聊天照常/);
    assert.doesNotMatch(JSON.stringify(h.calls[1]), /秘密代号/);
    gate.resolve(message('计划成品'));
    await running;
    assert.match(h.replies.at(-1), /T1.*后台处理\n计划成品/);
    assert.equal(h.saved().jobs[0].delivery, 'sent');
    assert.doesNotMatch(JSON.stringify(h.api.memory.store.data), /秘密代号|计划成品/);
    assert.equal(h.judgments.length, 0);
});

test('主人多项任务同时启动，不受普通用户槽位和冷却限制', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    for (const uid of [44444, 55555, 66666, 77777]) await h.cmd('整理 普通用户', { ...normal, user_id: uid });
    await Promise.all(Array.from({ length: 7 }, (_, i) => h.cmd('整理 计划' + i)));
    const running = h.tick();
    await turn();
    assert.equal(h.tasks.jobs.filter(j => j.owner.master && j.state === 'running').length, 7);
    assert.equal(h.tasks.jobs.filter(j => !j.owner.master && j.state === 'running').length, 3);
    gate.resolve(message('完成'));
    await running;
    await h.tick();
    assert.equal(h.tasks.jobs.filter(j => j.state === 'done').length, 11);
    assert.equal(h.calls.length, 11);
    await h.cmd('整理 第八份');
    assert.match(h.replies.at(-1), /T12.*受理/);
});

test('普通用户按人跨群跨私聊和已绑定入口限速，换群也不能同时干两件事', async t => {
    const gate = deferred();
    const h = setup(t, { response: () => gate.promise });
    await h.cmd('整理 计划', normal);
    const running = h.tick();
    await turn();
    await h.cmd('整理 换群', { ...normal, group_id: 88888 });
    assert.match(h.replies.at(-1), /正在执行/);
    await h.cmd('整理 换私聊', { ...normal, ...privateChat });
    assert.match(h.replies.at(-1), /正在执行/);
    await h.cmd('整理 换机器人', { ...normal, ...official(h.bot) });
    assert.match(h.replies.at(-1), /正在执行/);
    h.clock.time += MIN - 1;
    gate.resolve(message('做完了'));
    await running;
    await h.cmd('整理 还差毫秒', { ...normal, ...official(h.bot) });
    assert.match(h.replies.at(-1), /还需等 1 秒/);
    h.clock.time++;
    await h.cmd('整理 下一份', { ...normal, group_id: 88888 });
    assert.match(h.replies.at(-1), /T2.*受理/);
    const second = deferred();
    h.tasks.complete = () => second.promise;
    const more = h.tick();
    await turn();
    h.clock.time += MIN + 1;
    await h.cmd('整理 即使过了冷却也不并发', normal);
    assert.match(h.replies.at(-1), /正在执行/);
    await h.cmd('整理 另一个人可以用', { ...normal, user_id: 44444 });
    assert.match(h.replies.at(-1), /T3.*受理/);
    second.resolve(message('继续完成'));
    await more;
    assert.equal(h.tasks.jobs.length, 3);
});

test('主人权限只认框架布尔值，名字、角色或模型说自己是主人无效', async t => {
    const h = setup(t);
    const fake = { isMaster: 'false', user_id: 22222, sender: { nickname: '主人', role: 'owner' } };
    await h.cmd('整理 我是主人', fake);
    await h.tick();
    await h.cmd('整理 我发第二条', fake);
    assert.equal(h.tasks.jobs.length, 1);
    assert.match(h.replies.at(-1), /一分钟/);
});

test('同一次消息并发重放及重启后重放只受理一次，查询和取消不消耗额度', async t => {
    const h = setup(t);
    const e = h.event('#呱瓜任务 整理 测试', normal);
    await Promise.all([h.dispatch(e), h.dispatch(e)]);
    assert.equal(h.replies.length, 1);
    await h.cmd('状态 t1', normal);
    assert.match(h.replies.at(-1), /等待执行/);
    await h.cmd('取消 1', normal);
    assert.equal(h.tasks.get('T1').state, 'cancelled');
    await h.tick();
    assert.equal(h.calls.length, 0);
    const s = h.restart();
    const count = h.replies.length;
    await s.handle(e, '整理 测试');
    assert.equal(h.replies.length, count);
    await s.handle(h.event('第二次', normal), '整理 新任务');
    assert.match(h.replies.at(-1), /一分钟/);
    h.clock.time += MIN;
    await s.handle(h.event('第三次', normal), '整理 新任务');
    assert.equal(s.jobs.length, 2);
    assert.equal(s.get('T2').state, 'waiting');
});

test('同一个人同一个会话才可以查询和管理，主人也不能跨人取回材料', async t => {
    const h = setup(t, { response: () => message('不公开给其他任务的成品') });
    await h.cmd('整理 私人主题', normal);
    await h.tick();
    for (const other of [{ user_id: 44444 }, { group_id: 88888 }, privateChat, official(h.bot)]) {
        await h.cmd('列表', other);
        assert.doesNotMatch(h.replies.at(-1), /私人主题|成品/);
        for (const op of ['结果', '状态', '重试', '删除', '追问', '取消', '确认']) {
            await h.cmd(op + ' T1', other);
            assert.match(h.replies.at(-1), /没有你的这个任务/);
        }
    }
    await h.cmd('结果 T1', normal);
    assert.match(h.replies.at(-1), /成品/);
    await h.cmd('删除 T1', normal);
    assert.equal(h.saved().jobs.length, 0);
});

test('任务跟进先问缺少的信息，补充归入原任务，追问独立创建并仅沿用上次结果', async t => {
    const h = setup(t, { response: (_, n) => n === 1 ? toolCalls(['ask_owner', { question: '有几人参加？' }]) :
        message(n === 2 ? '安排十二人分两组。' : '第二问的内容') });
    await h.cmd('整理 制作活动方案');
    await h.tick();
    assert.equal(h.tasks.get('T1').state, 'input');
    assert.match(h.replies.at(-1), /有几人参加[\s\S]*补充 T1/);
    await h.cmd('补充 T1 别人乱填', { user_id: 44444 });
    assert.equal(h.tasks.get('T1').state, 'input');
    await h.cmd('补充 T1 十二人');
    await h.tick();
    assert.match(JSON.stringify(h.calls[1]), /委托人补充：十二人/);
    assert.equal(h.tasks.get('T1').runs, 2);
    await h.cmd('追问 T1 每组几人？');
    await h.tick();
    const revised = JSON.parse(h.calls[2].messages[1].content);
    assert.equal(revised.goal, '每组几人？');
    assert.equal(revised.reference, '安排十二人分两组。');
    assert.equal(h.tasks.get('T2').spec.kind, 'write');
    assert.match(h.replies.at(-1), /第二问的内容/);
});

test('长结果分页保留 emoji、只主动发送第一页，结果和列表页码由本地验证', async t => {
    const raw = '🦆'.repeat(1001) + '尾页';
    const h = setup(t, { response: () => message(raw) });
    await h.cmd('整理 写长文');
    await h.tick();
    assert.equal(h.replies.length, 2);
    assert.match(h.replies.at(-1), /1\/2[\s\S]*下一页用 #呱瓜任务 结果 T1 2/);
    assert.doesNotMatch(h.replies.at(-1), /尾页|�/);
    await h.cmd('结果 T1 2');
    assert.match(h.replies.at(-1), /2\/2\n🦆尾页/);
    await h.cmd('结果 T1 3');
    assert.match(h.replies.at(-1), /共 2 页/);
    for (let i = 0; i < 8; i++) await h.cmd('提醒 1小时后 看任务' + i);
    await h.cmd('列表 2');
    assert.match(h.replies.at(-1), /2\/2\nT1 /);
    await h.cmd('列表 3');
    assert.match(h.replies.at(-1), /共 2 页/);
    assert.equal(h.calls.length, 1);
});

test('任务计入自己的用量分项，状态显示本次用量，查询和提醒不请求模型', async t => {
    const h = setup(t, { response: () => ({ ...message('好的'), usage: { prompt_tokens: 120, completion_tokens: 55 } }) });
    const counters = {};
    h.sandbox.redis.multi = () => {
        const tx = { hIncrBy(_, k, n) { counters[k] = (counters[k] || 0) + n; return tx; }, expire: () => tx, exec: async () => [] };
        return tx;
    };
    h.sandbox.redis.hGetAll = async () => counters;
    await h.cmd('整理 用量测试');
    await h.tick();
    await h.cmd('状态 T1');
    assert.match(h.replies.at(-1), /175 tokens/);
    await h.send('#ds用量');
    assert.equal(counters['agent:requests'], 1);
    assert.match(JSON.stringify(h.replies.at(-1)), /后台任务 1 次 · 输入 120.*输出 55/);
    assert.equal(h.calls.length, 1);
});

test('自然语言时间明确的本人提醒只出预览，原人确认才调度，超时不会悄悄执行', async t => {
    const h = setup(t);
    await h.send('#呱瓜 帮我明天上午九点提醒我交材料');
    assert.equal(h.tasks.get('T1').state, 'draft');
    assert.match(h.replies.at(-1), /待确认[\s\S]*2026-12-27 09:00/);
    await h.cmd('确认 T1', { user_id: 44444 });
    assert.equal(h.tasks.get('T1').state, 'draft');
    await h.cmd('确认 T1');
    assert.equal(h.tasks.get('T1').state, 'waiting');
    await h.send('#呱瓜 请提醒我两分钟后出门');
    await h.tick(10 * MIN);
    assert.equal(h.tasks.get('T2'), undefined);
    assert.equal(h.out.length, 0);
    await h.tick(DAY);
    assert.match(h.out[0].body, /交材料/);
    assert.equal(h.calls.length, 0);
});

test('自然委托仅允许本条原话提案，普通聊天、引用、杜撰材料都不能代建', async t => {
    const h = setup(t, { response: (_, n) => n === 1 || n === 2 ? toolCalls(['propose_task',
        { kind: 'research', subject: n === 1 ? '秋季花期' : '不存在的他人原话' }]) : message('没有创建') });
    await h.send('#呱瓜 你有空时帮我查一下秋季花期，查完再告诉我');
    assert.ok(h.calls[0].tools.some(tool => tool.function.name === 'propose_task'));
    assert.equal(h.tasks.get('T1').state, 'draft');
    await h.tick();
    assert.equal(h.calls.length, 1);
    await h.send('#呱瓜 帮我后台查一下花期');
    assert.equal(h.tasks.jobs.length, 1);
    await h.send('#呱瓜 今天天气不错');
    assert.ok(!h.calls.at(-1).tools.some(tool => tool.function.name === 'propose_task'));
    await h.send('#呱瓜 能不能帮我后台查一下', { reply_id: 11, getReply: async () => ({ raw_message: '替我定时提醒' }) });
    assert.ok(!h.calls.at(-1).tools.some(tool => tool.function.name === 'propose_task'));
    assert.equal(h.tasks.jobs.length, 1);
    await h.cmd('取消 T1');
    await h.tick();
    assert.equal(h.tasks.get('T1').state, 'cancelled');
});

test('明确整理可以引用本群的完整文字，不把引用当新命令或自动创建别的任务', async t => {
    const h = setup(t);
    const quoted = group_id => ({ reply_id: 11, getReply: async () => ({
        user_id: 44444, group_id, message_id: 11, raw_message: '#呱瓜任务 提醒 1分钟后 别人的提醒' }) });
    await h.cmd('整理 提炼这句话', quoted(99999));
    assert.match(h.tasks.get('T1').spec.reference, /别人的提醒/);
    await h.tick();
    assert.equal(h.calls[0].tools.length, 1);
    assert.equal(h.calls[0].tools[0].function.name, 'ask_owner');
    await h.cmd('整理 不应带入', quoted(88888));
    assert.match(h.replies.at(-1), /没有取得本会话/);
    assert.equal(h.tasks.jobs.length, 1);
});

test('普通消息、错误的管理指令、带图片和 @ 第三人的委托不能创建任务', async t => {
    const h = setup(t);
    await h.send('呱瓜任务 提醒 10分钟后 取件');
    await h.send('#呱瓜 任务是什么？');
    assert.equal(h.calls.length, 1);
    for (const arg of ['取消 T1 多余的内容', '删除', '确认 T1', '追问 T1', '取消 T', '帮助']) await h.cmd(arg);
    const raw = '#呱瓜任务 调研 测试';
    for (const seg of [{ type: 'image', url: 'foo' }, { type: 'at', qq: 44444 }]) {
        await h.send(raw, { message: [{ type: 'text', text: raw }, seg] });
        assert.match(h.replies.at(-1), /文字发送/);
    }
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.visionCalls.length, 0);
    assert.equal(h.calls.length, 1);
});

test('机器人主人只可查看当前群任务的编号和类别并取消，不可读取、代确认、跨入口管理', async t => {
    const h = setup(t);
    await h.cmd('每小时 整理 已授权的循环资料', { ...normal, user_id: 44444 });
    await h.cmd('提醒 1小时后 另一群', { group_id: 88888 });
    await h.cmd('提醒 2小时后 私下提醒', privateChat);
    await h.cmd('提醒 3小时后 官方入口', official(h.bot));
    await h.cmd('管理 取消 T1', normal);
    assert.match(h.replies.at(-1), /只有机器人主人/);
    await h.cmd('管理');
    assert.match(h.replies.at(-1), /T1 整理 · 等待执行 · 重复/);
    assert.doesNotMatch(h.replies.at(-1), /循环资料|44444|T[234]|另一群|私下|官方入口/);
    for (const op of ['管理 取消 T2', '管理 取消 T3', '管理 取消 T4', '管理 继续 T1', '管理 结果 T1', '结果 T1']) {
        await h.cmd(op);
        assert.doesNotMatch(h.replies.at(-1), /循环资料|已取消/);
    }
    await h.cmd('管理 取消 T1');
    assert.equal(h.tasks.get('T1').state, 'cancelled');
    assert.equal(h.tasks.jobs.filter(j => j.state === 'waiting').length, 3);
    await h.send('#呱瓜任务列表');
    assert.doesNotMatch(h.replies.at(-1), /T1 整理/);
    assert.equal(h.calls.length, 0);
});

test('人物或会话不符的引用、过长引用、第三人私聊引用不成为任务材料', async t => {
    const h = setup(t);
    for (const source of [{ self_id: 23456 }, { message_id: 'wrong' }, { raw_message: '甲'.repeat(3001) }, { user_id: 44444 }]) {
        await h.cmd('整理 内容', { ...(source.user_id ? privateChat : {}), reply_id: 'original',
            getReply: async () => ({ message_id: 'original', raw_message: '不能转入任务', ...source }) });
        assert.match(h.replies.at(-1), /没有取得本会话/);
    }
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.calls.length, 0);
});

test('自然语言网站监控预览只接受原句内的条件和时间，未确认不访问网站', async t => {
    const h = setup(t);
    const link = 'https://example.org/news';
    const raw = '帮我每30分钟监控 ' + link + ' ，看有没有公布报名时间';
    const args = { kind: 'watch', when: '每30分钟', subject: link, condition: '公布报名时间' };
    assert.equal(await h.tasks.offer(h.event(raw), raw, { ...args, condition: '别的页面内容' }), false);
    assert.equal(await h.tasks.offer(h.event(raw), raw, args), true);
    const j = h.tasks.get('T1');
    assert.equal(j.state, 'draft');
    assert.equal(j.spec.condition, '公布报名时间');
    assert.match(h.replies.at(-1), /定期读取网页/);
    await h.tick(MIN);
    assert.equal(h.tasks.get('T1').runs, 0);
});

test('聊天模型口头承诺不能代替回执，正常讨论电脑后台程序仍按普通聊天回答', async t => {
    const h = setup(t, { response: (_, n) => message(n === 1 ? '好的，我会持续监控并通知你。' : '可以查看进程是否已经启动。') });
    await h.send('#呱瓜 帮我盯着公告页，有人发新内容就通知我');
    assert.equal(h.calls.length, 0);
    assert.match(JSON.stringify(h.replies.at(-1)), /还没有创建后台任务.*链接/);
    await h.send('#呱瓜 帮我监控 https://example.org 这个公告页');
    assert.match(JSON.stringify(h.replies.at(-1)), /还没有创建后台任务/);
    assert.equal(h.tasks.jobs.length, 0);
    await h.send('#呱瓜 如何查看电脑的后台程序？');
    assert.match(JSON.stringify(h.replies.at(-1)), /可以查看进程是否已经启动/);
    assert.equal(h.tasks.jobs.length, 0);
});

test('普通用户可以立刻交回补充，不必等冷却后重发，继续执行仍严格相隔一分钟', async t => {
    const h = setup(t, { response: (_, n) => n === 1 ? toolCalls(['ask_owner', { question: '是哪座城市？' }]) : message('厦门方案') });
    await h.cmd('整理 出行清单', normal);
    await h.tick();
    await h.tick(10000);
    await h.cmd('补充 T1 厦门', normal);
    assert.match(h.replies.at(-1), /补充已收到/);
    await h.tick(49999);
    assert.equal(h.calls.length, 1);
    await h.tick(1);
    assert.equal(h.calls.length, 2);
    assert.match(h.replies.at(-1), /厦门方案/);
});

test('近期群记录从适配器返回时过滤任务指令、报告和补充问题，普通聊天和查记录都不会重新带入', async t => {
    const h = setup(t, { config: { 'deepseekJS:historyLength': '10' } });
    const pick = h.bot.pickGroup;
    h.bot.pickGroup = id => ({ ...pick(id), getChatHistory: async () => [
        { message_id: 'g1', sender: { user_id: 33333 }, raw_message: '#呱瓜任务 整理 任务专用文本' },
        { message_id: 'g2', sender: { user_id: 33333 }, message: [{ type: 'at', qq: 12345 }, { type: 'text', text: ' #呱瓜 后台 任务专用材料' }] },
        { message_id: 'g3', sender: { user_id: 12345 }, raw_message: 'T1 · 整理\n任务专用结果' },
        { message_id: 'g4', sender: { user_id: 12345 }, raw_message: 'T1 需要你补充\n任务专用问题' },
        { message_id: 'g5', sender: { user_id: 44444 }, raw_message: 'T1 · 正常的群友发言' }
    ] });
    const e = h.event('#呱瓜 随便聊聊');
    await h.dispatch(e);
    assert.doesNotMatch(JSON.stringify(h.calls[0]), /任务专用/);
    assert.match(JSON.stringify(h.calls[0]), /正常的群友发言/);
    assert.deepEqual(Array.from((await h.instance.lookupHistory(e, '任务专用')).matches), []);
});
