import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, message, turn } from './plugin-harness.mjs';
import { DAY, MIN, normal, official, setup, start, toolCalls } from './task-fixtures.mjs';
import { offlineOnly, parsePlan, proposalPlan, readSchedule, taskTime } from '../guagua-task-plan.mjs';

const scope = '12345:group:99999';
const classify = args => toolCalls(['propose_task', args]);
const python = '麻烦你帮我后台查一下 Python 3.13 和 3.14 正式版各是哪天发布的，查完再告诉我。';
const indirect = '等你有空，帮我核实这两版的发布日，弄清了再发我，不着急。';
const write = '我把要点直接给你：周五开会，周一交稿。你在后台整理成一条简短通知，做好后发给我，不要联网。';
const news = '每天早上八点，帮我把前一天的航天新闻整理成三条简报发给我。';
const watch = '帮我每30分钟盯着 https://www.python.org/downloads/ 这个网页，出现 Python 3.16.0 正式版时通知我。';
const travel = '我现在没空等，等你把成都和重庆的周末出行方案比完了再丢给我就行。';
const cmd = text => '#呱瓜 ' + text;
const chatReply = text => message({ reply_format: 'guagua-v1', action: 'reply', mode: 'chat', messages: [text] });

// 现场合成输入及当时的结构化返回。只回放文字，不需要模型、网关、QQ 账号或联网。
test('九条明确委托均保留任务语义，只有一条需要独立识别，确认前不收录或联网', async t => {
    const cases = [
        ['明天早上九点喊我去取快递', 'reminder', '去取快递', 0],
        ['每周五18:00提醒我交周报', 'reminder', '交周报', 7 * DAY],
        [python, 'research', python, 0],
        [news, 'research', news, DAY],
        [write, 'write', write, 0],
        [watch, 'watch', 'https://www.python.org/downloads/ 条件 出现 Python 3.16.0 正式版', 30 * MIN],
        ['我下午有会，麻烦你在今天下午三点提醒我带上投影线。', 'reminder', '带上投影线。', 0],
        [travel, 'auto', travel, 0, { kind: 'auto' }],
        ['能不能过二十分钟戳我一下，该拿外卖了。', 'reminder', '该拿外卖了。', 0]
    ];
    let observations = 0, net = 0, intent = 0;
    for (const [raw, kind, text, every, decision] of cases) {
        const h = setup(t, {
            extraction: () => { observations++; return message({ memories: [] }); },
            http: { post: async () => { net++; throw Error('no network'); } },
            response: () => classify(decision)
        });
        h.api.memory.store.appendHistory(scope, [{ role: 'user', content: '另一个人的私密材料' }], 5);
        await h.send(cmd(raw), normal);
        await h.api.memory.extractionTask;
        await h.tick();
        const j = h.tasks.get('T1');
        assert.equal(j?.state, 'draft', raw);
        assert.equal(j.spec.kind, kind, raw);
        assert.equal(j.spec.text, text);
        assert.equal(j.spec.every, every);
        assert.equal(j.runs, 0);
        assert.equal(h.calls.length, decision ? 1 : 0);
        assert.equal(h.api.memory.store.history(scope, 5).length, 1);
        assert.deepEqual(h.api.memory.store.data.records, []);
        assert.equal(h.replies.length, 1);
        if (decision) {
            const p = h.calls[0];
            intent++;
            assert.deepEqual(p.tools.map(v => v.function.name), ['propose_task']);
            assert.equal(p.messages.length, 2);
            assert.equal(JSON.parse(p.messages[1].content).text, raw);
            assert.equal(p.thinking.type, 'disabled');
            assert.doesNotMatch(JSON.stringify(p), /另一个人的私密材料|33333|99999|member_profile_query|web_search|chat_history/);
        }
    }
    assert.deepEqual([observations, net, intent], [0, 0, 1]);
});

test('一次提醒、每隔两小时、后置条件及材料在先的离线委托不依赖模型改写', async t => {
    const h = setup(t);
    const extra = '帮我在后台把这段话压缩到十五个字，弄好了再发我，别联网：十点开会，会议室改到三楼。';
    const page = '麻烦持续看一下 https://example.com/news ，只要写明了报名截止日期就告诉我，每小时看一次。';
    for (const input of [extra, '每隔两小时喊我起来走走。', '明天中午十二点记得叫我去取蛋糕，别提前。', page, '过半个小时戳我一下，关火']) {
        await h.send(cmd(input));
    }
    const [a, b, c, d, e] = h.tasks.jobs;
    assert.equal(a.spec.text, extra);
    assert.equal(a.spec.kind, 'write');
    assert.equal(b.spec.every, 120 * MIN);
    assert.equal(b.spec.text, '起来走走。');
    assert.equal(taskTime(c.due), '2026-12-27 12:00:00');
    assert.equal(d.spec.condition, '只要写明了报名截止日期');
    assert.equal(d.spec.every, 60 * MIN);
    assert.equal(e.due, start + 30 * MIN);
    assert.equal(h.calls.length, 0);
    await h.cmd('确认 T2');
    await h.tick(120 * MIN);
    assert.match(h.out[0].body, /起来走走/);
    assert.equal(h.calls.length, 0);
});

test('离线委托的前置材料、任务要求与网络限制一起持久化，确认后不再追问已有材料', async t => {
    let net = 0;
    const h = setup(t, { response: () => message('周五开会，周一交稿。'), http: { post() { net++; throw Error(); } } });
    await h.send(cmd(write), normal);
    assert.match(h.replies[0], /周五开会，周一交稿/);
    const service = h.restart();
    assert.equal(service.get('T1').spec.text, write);
    await service.handle(h.event('确认', normal), '确认 T1');
    await service.tick();
    assert.equal(service.get('T1').state, 'done');
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.calls[0].tools.map(o => o.function.name), ['ask_owner']);
    assert.equal(JSON.parse(h.calls[0].messages[1].content).goal, write);
    assert.equal(net, 0);
    assert.match(h.replies.at(-1), /周五开会，周一交稿/);
});

test('模型摘录即使是原句子串也不能吃掉材料，禁止凭空补时间、条件或改收件人', async t => {
    const raw = '项目代号海风。帮我在后台整理成一条简短通知，做好后发给我。';
    const h = setup(t, { response: () => classify({ kind: 'write', subject: '整理成一条简短通知，做好后发给我' }) });
    await h.send(cmd(raw), normal);
    assert.equal(h.tasks.get('T1').spec.text, raw);
    for (const args of [{ kind: 'research', when: '明天上午九点' }, { kind: 'write', subject: '编造的内容' },
        { kind: 'watch', subject: 'https://example.org/' }, { kind: 'auto', condition: '别的要求' }]) {
        assert.equal(proposalPlan(raw, args, start), null);
    }
    assert.equal(proposalPlan('每天早上八点叫我吃饭', { kind: 'reminder', when: '八点', subject: '吃饭' }, start), null);
    assert.equal(proposalPlan('请你明天中午十二点私聊小明催他交作业。', { kind: 'reminder', when: '明天中午十二点', subject: '催他交作业' }, start), null);
});

test('翻译、引语、能力咨询、否定和反悔不出任务预览，不会取消旧任务', async t => {
    const h = setup(t, { response: () => chatReply('正常回答') });
    await h.cmd('提醒 30分钟后 吃饭');
    for (const raw of [
        '不要帮我设定时提醒，我只是想问问你能不能每天发简报。',
        '小周说“明天十点提醒我交表”，你帮我把这句话翻译成英语。',
        '为什么电脑后台更新会变慢？一句话解释。',
        '明天早上九点提醒我喝水就不用了，我自己会记得。',
        '帮我每天早上八点发天气简报，不对，取消吧，不要建任务。',
        '不用现在做，等我明天问你时再帮我整理这篇稿子。',
        '帮我把“今晚八点提醒我抢票”翻成日语就行，别真的设。',
        '我准备做个每天早上九点提醒吃饭的应用，你觉得第一版要有哪些功能？'
    ]) {
        await h.send(cmd(raw));
        assert.equal(h.tasks.jobs.length, 1, raw);
        assert.equal(h.tasks.get('T1').state, 'waiting');
    }
    assert.ok(h.calls.every(p => !p.tools?.some(tool => tool.function.name === 'propose_task')));
    assert.doesNotMatch(JSON.stringify(h.replies), /待确认/);
});

test('缺少时间或链接时澄清，不去同步搜索也不写入记忆，拒绝代发私聊', async t => {
    let extraction = 0;
    const h = setup(t, { response: () => message({ kind: 'clarify' }),
        extraction: () => { extraction++; return message({ memories: [] }); } });
    for (const [raw, answer] of [
        ['最近比较忙，帮我定时提醒我交周报吧。', /时间/],
        ['帮我监控一下那个报名页面，有名额了就通知我。', /链接/],
        ['每周帮我汇总一次编程新闻吧，具体哪天我还没定。', /时间/],
        ['请你明天中午十二点私聊小明催他交作业。', /不能代发/]
    ]) {
        await h.send(cmd(raw));
        assert.match(h.replies.at(-1), answer);
    }
    await h.api.memory.extractionTask;
    assert.equal(extraction, 0);
    assert.equal(h.tasks.jobs.length, 0);
    assert.ok(h.calls.length <= 1);
});

test('意图识别中断、格式错误、越权工具或额外路由字段都不发送或执行', async t => {
    const wrong = [
        message('{"kind":"research"}', 'length'),
        message('{"reply_format":"guagua-v1","messages":["创建好了"］'),
        classify({ kind: 'auto', recipient: 'other' }),
        toolCalls(['web_search', { query: '未经确认' }]),
        toolCalls(['propose_task', { kind: 'research' }], ['web_search', { query: '其他要求' }]),
        message('我会给你设好提醒。')
    ];
    let http = 0;
    const h = setup(t, { response: (_, n) => wrong[n - 1], http: { post() { http++; throw Error(); } } });
    for (let i = 0; i < wrong.length; i++) await h.send(cmd(indirect));
    assert.equal(h.calls.length, wrong.length);
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(http, 0);
    assert.equal(h.replies.length, wrong.length);
    assert.doesNotMatch(JSON.stringify(h.replies), /创建好了|我会给你|guagua-v1|未经确认/);
});

test('普通用户识别请求去重、跨入口串行，任务确认后沿用一分钟冷却，主人可并发', async t => {
    const pending = deferred();
    const h = setup(t, { response: () => pending.promise });
    const e = h.event(cmd(indirect), normal);
    const first = h.dispatch(e);
    await turn();
    await h.dispatch(e);
    await h.send(cmd(travel), { ...normal, ...official(h.bot) });
    assert.equal(h.calls.length, 1);
    const second = h.send(cmd(indirect), { user_id: 22222 });
    const third = h.send(cmd(indirect), { user_id: 22222 });
    await turn();
    assert.equal(h.calls.length, 3);
    pending.resolve(classify({ kind: 'research' }));
    await Promise.all([first, second, third]);
    assert.equal(h.tasks.intents.size, 0);
    assert.equal(h.tasks.jobs.length, 3);
    await h.dispatch(e);
    assert.equal(h.calls.length, 3);
    const own = h.tasks.jobs.find(j => !j.owner.master);
    await h.cmd('确认 ' + own.id, normal);
    await h.send(cmd(travel), normal);
    assert.equal(h.calls.length, 3);
    assert.match(h.replies.at(-1), /执行|一分钟/);
});

test('识别中的重置、退群、卸载和超时使迟到的决策失效', async t => {
    for (const op of ['reset', 'notice', 'dispose', 'timeout']) {
        const gate = deferred();
        let signal;
        const h = setup(t, { response: (_, __, opts) => { signal = opts.signal; return gate.promise; } });
        const pending = h.send(cmd(indirect), normal);
        await turn();
        if (op === 'reset') await h.send('#结束对话', normal);
        if (op === 'notice') h.tasks.notice(h.event('', { post_type: 'notice', notice_type: 'group_decrease' }));
        if (op === 'dispose') h.tasks.dispose();
        if (op === 'timeout') await h.clock.advance(15001);
        await pending;
        assert.equal(signal.aborted, true, op);
        gate.resolve(classify({ kind: 'research' }));
        await turn();
        assert.equal(h.tasks.jobs.length, 0);
        assert.equal(h.tasks.intents.size, 0);
        assert.doesNotMatch(JSON.stringify(h.replies), /待确认/);
    }
});

test('普通聊天与显式记忆请求不进入任务识别，意图模型的 none 只退回一次普通回答', async t => {
    const h = setup(t, { response: p => p.tools.some(x => x.function.name === 'propose_task') ?
        message({ kind: 'none' }) : chatReply('按聊天处理') });
    await h.send(cmd('记住我每周三会去打球'));
    await h.send(cmd('我每天早上都喝咖啡'));
    const before = h.calls.length;
    await h.send(cmd('帮我看看后台配置是否合理'));
    assert.equal(h.calls.length - before, 2);
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.calls.filter(c => c.tools.some(v => v.function.name === 'propose_task')).length, 1);
    assert.match(JSON.stringify(h.replies.at(-1)), /按聊天处理/);
});

test('识别与执行分开计量，只用当前发言，未确认不收取执行额度', async t => {
    const h = setup(t, { response: (p, n, opts) => {
        assert.equal(opts.timeout, 15000);
        assert.equal(opts.maxRetries, 0);
        return { ...message({ kind: 'research' }), usage: { prompt_tokens: 240, completion_tokens: 14 } };
    } });
    const counters = {};
    h.sandbox.redis.multi = () => {
        const tx = { hIncrBy(_, k, n) { counters[k] = (counters[k] || 0) + n; return tx; }, expire: () => tx, exec: async () => [] };
        return tx;
    };
    h.sandbox.redis.hGetAll = async () => counters;
    await h.send(cmd('等你有空，帮我查清楚天问一号着陆地点和时间，弄清了再发我，不着急。'), normal);
    await h.send('#ds用量');
    assert.match(JSON.stringify(h.replies.at(-1)), /任务识别 1 次 · 输入 240.*输出 14/);
    assert.equal(h.tasks.get('T1').spec.kind, 'research');
    assert.equal(counters['agent:requests'], undefined);
    assert.equal(counters['extract:requests'], undefined);
    assert.deepEqual(h.saved().rates, {});
});

test('分别搜索正常联网，禁止搜索优先，口语相对时间的原文及限制有效', () => {
    for (const text of ['请分别搜索两份文件', '分别联网查询', '特别搜索一下']) {
        assert.equal(offlineOnly(text), false);
        assert.equal(parsePlan('调研 ' + text, start).kind, 'research');
    }
    for (const text of ['请别搜索', '别联网', '不要分别搜索', '无需再去联网', '不需要上网', '仅用所给材料']) {
        assert.equal(offlineOnly(text), true);
        assert.throws(() => parsePlan('调研 ' + text, start));
        assert.equal(parsePlan('帮我总结，' + text, start).kind, 'write');
    }
    const scheduled = readSchedule('过二十分钟戳我', start);
    assert.equal(scheduled.label, '过二十分钟');
    assert.equal(scheduled.at, start + 20 * MIN);
    assert.equal(scheduled.rest, '戳我');
    assert.throws(() => readSchedule('过0分钟', start));
    assert.equal(readSchedule('过一刻钟', start).at, start + 15 * MIN);
});

test('提醒内容含否定或联系他人的事项不改变投递对象，跨会话发信不能混入任务', async t => {
    const h = setup(t);
    for (const raw of [
        '明天九点提醒我喝水，不用提醒了。', '请不要明天九点提醒我交表。', '明天九点提醒我喝水，不过不要真的提醒。',
        '帮我每天早上九点提醒一下小明开会', '每天早上八点私信我天气简报', '每天8点发简报到别的群'
    ]) {
        await h.send(cmd(raw));
        assert.equal(h.tasks.jobs.length, 0, raw);
    }
    await h.cmd('后台 每天帮我发消息给小明');
    assert.match(h.replies.at(-1), /不能代发/);
    await h.send(cmd('明天九点提醒我别忘了喝水'));
    await h.send(cmd('每周五下午六点提醒我给小明发消息'));
    assert.equal(h.tasks.get('T1').spec.text, '别忘了喝水');
    assert.equal(h.tasks.get('T2').spec.text, '给小明发消息');
    assert.equal(h.tasks.get('T2').owner.uid, '33333');
    assert.equal(h.calls.length, 0);
});

test('讨论、转述、普通习惯不调用任务模型，写会议通知和定时翻译不误判为转述', async t => {
    const h = setup(t, { response: () => chatReply('普通回答') });
    for (const text of [
        '小王说，麻烦你明天九点提醒我开会', '明天九点提醒我开会，这只是个例子',
        '我每天早上8点看新闻', '每天早上八点发新闻，多少钱？', '我最近在后台做了些准备',
        '我说的是“明天九点提醒我开会”，这句话怎么改？'
    ]) await h.send(cmd(text));
    assert.equal(h.tasks.jobs.length, 0);
    assert.ok(h.calls.every(p => !p.tools?.some(v => v.function.name === 'propose_task')));
    await h.send(cmd('我把要点给你，帮我在后台整理成会议通知发给我，不要联网'));
    await h.send(cmd('能否帮我在后台把这些话翻译成英语，完成后发给我，不联网'));
    await h.send(cmd('明天九点叫我翻译这篇文档'));
    assert.deepEqual(h.tasks.jobs.map(j => j.spec.kind), ['write', 'write', 'reminder']);
});

test('时间作用于核对材料和作用于执行是两件事，拒绝少半个日期或多组执行时间', async t => {
    const h = setup(t, { response: () => classify({ kind: 'research' }) });
    await h.send(cmd('帮我在后台核对明天早上十点的天气，查完再告诉我。'));
    await h.send(cmd('帮我明天早上十点查一下天气，查完再告诉我。'));
    await h.send(cmd('帮我后台看看2024-10-07 16:00发的公告'));
    assert.equal(h.tasks.get('T1').due, start);
    assert.equal(h.tasks.get('T2').due, start + DAY);
    assert.equal(h.tasks.get('T3').due, start);
    await h.send(cmd('帮我明天09:00和下午三点提醒我喝水'));
    assert.match(h.replies.at(-1), /分开/);
    assert.equal(h.tasks.jobs.length, 3);
    assert.equal(proposalPlan('请提醒我下周五下午一点开会', { kind: 'reminder', when: '下午一点', subject: '开会' }, start), null);
    assert.equal(taskTime(readSchedule('今晚八点半', start).at), '2026-12-26 20:30:00');
    assert.equal(taskTime(readSchedule('明早八点', start).at), '2026-12-27 08:00:00');
});

test('识别阶段不能创建无条件监控或用截短的网址替换有条件的完整网页', () => {
    const link = 'https://example.org/notice?section=release';
    const raw = '帮我每小时监控 ' + link + ' ，只要写明了截止日期就告诉我';
    assert.equal(proposalPlan(raw, { kind: 'watch', when: '每小时', subject: link }, start), null);
    assert.equal(proposalPlan(raw, { kind: 'watch', when: '每小时', subject: 'https://example.org/notice', condition: '截止日期' }, start), null);
    assert.equal(proposalPlan(raw, { kind: 'watch', when: '每小时', subject: link, condition: '写明了截止日期' }, start).condition, '写明了截止日期');
});

test('识别阶段不暴露带凭据的链接、超长材料，拒绝后不进入聊天提取', async t => {
    let extracted = false;
    const h = setup(t, { extraction: () => { extracted = true; return message({ memories: [] }); } });
    await h.send(cmd('帮我后台查一下 https://example.org/api?token=should_not_escape'));
    await h.send(cmd('帮我后台查一下 ' + '甲'.repeat(3100)));
    assert.equal(h.calls.length, 0);
    assert.equal(extracted, false);
    assert.equal(h.tasks.jobs.length, 0);
    assert.doesNotMatch(JSON.stringify([h.replies, h.logs, h.api.memory.store.data]), /should_not_escape/);
});

test('近期群历史也过滤已分流的自然委托和预览，保留日常发言', async t => {
    const h = setup(t);
    const e = h.event('');
    for (const text of [write, travel, news, watch]) {
        assert.equal(h.instance.taskHistoryRow(e, { user_id: 33333, raw_message: cmd(text) }), true);
    }
    assert.equal(h.instance.taskHistoryRow(e, { user_id: 33333, raw_message: cmd('我每天早上都喝咖啡') }), false);
});

test('材料里的作息时间不能升级为定期任务，委托本身给出的周期要保留', async t => {
    const h = setup(t);
    const inputs = [
        '麻烦你在后台整理这段话，别联网。原文：每天早上八点开会，每隔两小时休息。',
        '帮我把“每天早上八点开会”在后台整理成通知，别联网。',
        '请在后台把每天早上八点的新闻改写成通知，别联网',
        '帮我在后台把下面的材料整理成一则通知，不联网，材料：每日8:00发车。'
    ];
    for (const input of inputs) {
        await h.send(cmd(input));
        const job = h.tasks.jobs.at(-1);
        assert.equal(job?.spec.text, input);
        assert.equal(job.spec.every, 0);
        assert.equal(job.due, start);
        assert.equal(job.spec.kind, 'write');
    }
    await h.send(cmd('帮我后台整理成一条通知，不联网，每周一上午九点发给我'));
    assert.equal(h.tasks.jobs.at(-1).spec.every, 7 * DAY);
    assert.equal(h.calls.length, 0);
});

test('监控设备和快递跟踪号是话题，不能借此要求用户给出网页监控链接', async t => {
    const h = setup(t, { response: p => p.tools?.some(x => x.function.name === 'propose_task') ?
        classify({ kind: 'research' }) : chatReply('按聊天回答') });
    for (const input of ['帮我选个监控摄像头', '帮我解释一下什么是包裹跟踪号']) {
        await h.send(cmd(input));
        assert.match(JSON.stringify(h.replies.at(-1)), /按聊天回答/);
    }
    await h.send(cmd('请帮我后台比较两种监控设备，查完再告诉我'));
    assert.equal(h.tasks.get('T1')?.spec.kind, 'research');
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every(p => !p.tools.some(t => t.function.name === 'propose_task')));
});
