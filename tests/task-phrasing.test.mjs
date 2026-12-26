import test from 'node:test';
import assert from 'node:assert/strict';
import { setup, start, MIN, normal, DAY, toolCalls } from './task-fixtures.mjs';
import { message } from './plugin-harness.mjs';
import { readSchedule, parsePlan, proposalPlan, taskTime } from '../guagua-task-plan.mjs';

const command = text => '#呱瓜 ' + text;
const python = '麻烦你帮我后台查一下 Python 3.13 和 3.14 正式版各是哪天发布的，查完再告诉我。';
const sqlite = '这事不急。帮我在后台核实 SQLite 哪一版开始支持 JSONB，查完再告诉我。';

test('三类实测漏判均从本人原话本地建立预览，确认前不花模型额度或写入记忆', async t => {
    for (const [text, at, subject, when] of [
        ['再过 15 分钟提醒我休息一下。', start + 15 * MIN, '休息一下。', '再过 15 分钟'],
        ['半个钟头以后提醒我把汤端出来。', start + 30 * MIN, '把汤端出来。', '半个钟头以后'],
        ['能不能帮我定一个明早七点的闹钟，提醒我起床？', start + DAY - 180 * MIN, '起床', '明早七点'],
        ['请你设个明晚 8 点半的闹铃，叫醒我看比赛。', start + DAY + 630 * MIN, '看比赛。', '明晚 8 点半'],
        ['麻烦你再过 一 个 钟头 后 戳我一下，收衣服。', start + 60 * MIN, '收衣服。', '再过 一 个 钟头 后']
    ]) {
        let extracted = 0;
        const h = setup(t, { extraction() { extracted++;return message({memories:[]}); } });
        await h.send(command(text), normal);
        await h.api.memory.extractionTask;
        const job = h.tasks.get('T1');
        assert.equal(job?.state, 'draft', text);
        assert.deepEqual([job.due, job.spec.text, job.spec.label], [at, subject, when]);
        assert.equal(job.spec.kind, 'reminder');
        assert.equal(job.spec.every, 0);
        assert.equal(h.calls.length + extracted, 0);
        await h.tick();
        assert.equal(h.out.length, 0);
        await h.cmd('确认 T1', normal);
        await h.tick(at - start);
        assert.equal(h.tasks.get('T1').state, 'done');
        assert.ok(h.out[0].body.includes(subject));
        assert.equal(h.calls.length, 0);
    }
});

test('时间扩展保留原句和普通用户频率，拒绝未知、拼接、伪造或截短时间', () => {
    assert.equal(readSchedule('每隔 2 个钟头 休息', start).every, 120 * MIN);
    assert.equal(parsePlan('提醒 过 半个 钟头 浇花', start).at, start + 30 * MIN);
    assert.equal(taskTime(readSchedule('明早上 7 点半', start).at), '2026-12-27 07:30:00');
    for (const s of ['每 50 秒 提醒 喝水', '提醒 过 0 钟头 喝水', '提醒 再过 1 5 分钟 喝水', '提醒 2 分钟前 喝水',
        '提醒 过 十一百 分钟 喝水', '提醒 25 点 起床', '提醒 每隔 半个钟头后 出门',
        '提醒 过 二十 分钟前 取件', '提醒 再过1小时30分钟 取件'])
        assert.throws(() => parsePlan(s, start, false), undefined, s);
    const raw = '帮我定一个明早七点的闹钟，提醒我起床';
    assert.equal(proposalPlan(raw, {kind:'reminder', when:'七点',subject:'起床'},start,false),null);
    assert.equal(proposalPlan('帮我把明早七点的闹钟写进文案，提醒我起床', {kind:'reminder', when:'明早七点',subject:'起床'},start,false),null);
});

test('明确在后台查证后交付的本人委托走本地预览，模型给 none 也不影响触发', async t => {
    for (const text of [python, sqlite, '帮我在后台搜一下月球采样计划，查好了再发给我。']) {
        const h = setup(t, { response: () => toolCalls(['propose_task', {kind:'none'}]) });
        await h.send(command(text), normal);
        assert.equal(h.tasks.get('T1')?.spec.kind, 'research', text);
        assert.equal(h.tasks.get('T1').spec.text, text);
        assert.equal(h.tasks.get('T1').state, 'draft');
        assert.equal(h.calls.length, 0);
    }
});

test('背景讨论、撤回、转述和无关时间不因新增的本地规则生成任务', async t => {
    const h = setup(t, {response:()=>message({kind:'none'})});
    for (const s of [
        '他问“帮我在后台查一下航班，查完再告诉我”怎么翻译？',
        '不用在后台查一下版本了，查完再告诉我那句作废。',
        '帮我把“定个明早七点的闹钟，提醒我起床”改写成宣传语。',
        '我想做个明早七点的闹钟提醒我起床的应用，你能写代码吗？',
        '帮我定一个明早七点的闹钟，提醒小明起床。', '请不要设一个明早七点的闹钟，提醒我起床。',
        '能不能帮我定一个明早七点和下午三点的闹钟，提醒我喝水。'
    ]) {
        await h.send(command(s));
        assert.equal(h.tasks.jobs.length,0,s);
    }
});

test('功能咨询和临时否定本地答复，不调模型，不产生待确认偏好，不删除旧任务', async t=>{
    let extracts=0;
    const h=setup(t,{extraction:()=>{extracts++;return message({memories:[]});}});
    await h.cmd('提醒 30分钟后 取快递');
    const e=h.event('普通消息');
    for(const raw of ['不要帮我设定时提醒，我只是想问问你能不能每天发简报。','你支持定时任务吗？先介绍一下功能，不要创建。',
        '你能不能每天发简报？','你有网页监控功能吗？','请问你是否支持后台任务？','定时任务怎么用？']){
        await h.send(command(raw),normal);
        const reply=h.replies.at(-1);
        assert.match(reply,/支持定时提醒、定期简报.*确认.*原会话.*没有创建任务/,raw);
        assert.equal(h.instance.taskHistoryRow(e,{user_id:33333,raw_message:command(raw)}),true);
        assert.equal(h.instance.taskHistoryRow(e,{user_id:e.self_id,raw_message:reply}),true);
    }
    for(const raw of ['今天不用给我设定时提醒了','明天早上九点提醒我喝水就不用了，我自己会记得。','暂时别帮我设置提醒']){
        await h.send(command(raw),normal);
        assert.match(h.replies.at(-1),/本条没有创建任务/,raw);
    }
    await h.api.memory.extractionTask;
    assert.equal(h.tasks.jobs.length,1);
    assert.equal(h.tasks.get('T1').state,'waiting');
    assert.equal(h.calls.length,0);
    assert.equal(extracts,0);
    assert.equal(h.api.memory.store.pending().length,0);
});

test('普通对话了解任务能力，翻译、产品讨论和约定好时间的委托不被功能介绍覆盖',async t=>{
    const h=setup(t,{response:()=>message('这里是普通回答。')});
    for(const raw of ['你都能做什么？','我准备做个每天早上九点提醒吃饭的应用，你觉得第一版要有哪些功能？',
        '帮我把“你支持定时任务吗”翻成英语。','他问“你能不能每天发简报”，怎么回答？']){
        await h.send(command(raw));
        assert.doesNotMatch(JSON.stringify(h.replies.at(-1)),/这里只介绍功能|确认后才执行/);
    }
    assert.match(h.calls[0].messages[0].content,/支持定时提醒、定期简报.*没有创建任务/);
    assert.equal(h.tasks.jobs.length,0);
    await h.send(command('能不能过二十分钟戳我一下，该拿外卖了。'));
    assert.equal(h.tasks.get('T1')?.spec.kind,'reminder');
});

test('接话和引用只过滤临时说明，其他人及明确的记忆请求不受影响',async t=>{
    const h=setup(t);
    const e=h.event('不要帮我设定时提醒，我只是想问问你能不能每天发简报。');
    const b=h.event('我周五下午在图书馆',{user_id:33333});
    const a=h.event('记住我不喜欢定时提醒');
    const scope=h.api.memory.source(e,'').session;
    const state={scope,participants:new Set([String(e.user_id),'33333'])};
    const batch=[e,b,a].map((event,i)=>({event,id:'Q'+i,userId:event.user_id,scope,raw:event.msg}));
    const input=h.instance.listeningIntakeItems(state,batch);
    assert.deepEqual(Array.from(input,x=>x.originId),['Q1','Q2']);
    assert.equal(input[1].requested,true);
    const seen=[];
    const observe=h.api.memory.observeMany.bind(h.api.memory);
    h.api.memory.observeMany=(items,opts)=>{seen.push(...items);return observe(items,opts);};
    const captured=h.instance.captureCommand(e,e.msg,state,true);
    assert.equal(seen.length,0);
    assert.equal(captured.sources[0].speakerId,String(e.user_id));
    h.instance.captureCommand(a,a.msg,state,true);
    assert.equal(seen.length,1);
    assert.equal(seen[0].requested,true);
});

test('把处理留到用户下次主动发问不生成后台任务或长期约定，引用翻译仍进普通聊天',async t=>{
    let extraction=0;
    const h=setup(t,{response:()=>message('正常翻译'),extraction:()=>{extraction++;return message({memories:[]});}});
    for(const raw of ['不用现在做，等我明天问你时再帮我整理这篇稿子。','先别查，等我再来问你时再查。']){
        await h.send(command(raw),normal);
        await h.api.memory.extractionTask;
        assert.match(JSON.stringify(h.replies.at(-1)),/等你再来问/);
        assert.equal(h.tasks.jobs.length,0);
        assert.equal(h.api.memory.store.data.records.length,0);
        assert.equal(extraction,0);
        assert.equal(h.calls.length,0);
    }
    await h.send(command('把“不用现在做，等我明天问你时再帮我整理这篇稿子”翻译成英文。'));
    assert.ok(h.calls.length);
    assert.doesNotMatch(JSON.stringify(h.replies.at(-1)),/这次没有创建任务/);
});
