// 可选联调，仅加载指定的接入模块。SDK、收发和模型全部模拟，不读取任何接入配置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { setup, MIN, normal } from './task-fixtures.mjs';
import { message } from './plugin-harness.mjs';

const modulePath = process.env.GUAGUA_QQ_ACCOUNT;
if (!modulePath) throw new Error('请将 GUAGUA_QQ_ACCOUNT 设为 QQAccount 的 lib/account.js 路径。');
const { QQAccount } = await import(pathToFileURL(modulePath).href);

function adapter(t) {
    const h = setup(t, {response:p=>p.response_format ? message({items:[{kind:'决定',text:'改在西体育馆。',refs:[1]}]}) : message('正常回复')});
    const sent = [], events = [];
    const sdk = {
        appId: '101010', send: async body => { sent.push(body); return { id: 'out-' + sent.length }; }
    };
    let bindings = { users: { memberABC: '33333' }, groups: { groupABC: '99999' } };
    const host = { em: (_, event) => events.push(event) };
    const account = new QQAccount(host, { id: 'QQBot-Agent' }, sdk,
        { identityStore: { mappings: () => structuredClone(bindings), observe() {} } });
    account.refreshIdentity();
    const bind = next => { bindings = next; account.refreshIdentity(); };
    let num = 0;
    const receive = async (text, kind = 'group', isMaster = true, reference = '', attachments = []) => {
        const content = kind === 'group' ? '<@101010> ' + text : text;
        account.receive({ kind, messageId: 'msg-' + ++num, msgIdx: 'ref-' + num, author: { id: 'memberABC', username: '测试成员' },
            groupOpenid: 'groupABC', timestamp: h.clock.time, content, raw: {}, refMsgIdx: reference, attachments });
        const e = events.shift();
        assert.ok(e);
        e.bot = account;
        e.msg = e.message.filter(s => s.type === 'text').map(s => s.text).join('').trim();
        e.isMaster = isMaster;
        await h.dispatch(e);
        return e;
    };
    return { ...h, account, receive, sent, bind };
}

test('QQAccount 群内 @ 与已绑定账号，受理和即时结果沿原消息递增 msg_seq', async t => {
    const h = adapter(t);
    const e = await h.receive('#呱瓜任务 整理 活动计划', 'group', false);
    assert.equal(e.group_id, 99999);
    assert.equal(e.user_id, 33333);
    assert.equal(e.qqbot.userId, 'qqbot_101010_c2c_memberABC');
    await h.tick();
    assert.equal(h.calls.length, 1);
    assert.deepEqual(h.sent.map(x => [x.target.scope, x.target.targetId, x.target.msgId, x.extra.msg_seq]), [
        ['group', 'groupABC', 'msg-1', 1], ['group', 'groupABC', 'msg-1', 2]
    ]);
    await h.cmd('整理 从个人入口再来一次', normal);
    assert.match(h.replies.at(-1), /一分钟/);
    await h.receive('#呱瓜任务 结果 T1', 'c2c', false);
    assert.match(h.sent.at(-1).content, /没有你的这个任务/);
});

test('QQAccount 私聊短提醒被动回复，长提醒主动发送原私聊，群号相同也不能串到 NapCat', async t => {
    const h = adapter(t);
    await h.receive('#呱瓜提醒 5分钟后 看书', 'c2c');
    await h.receive('#呱瓜提醒 2小时后 休息', 'c2c');
    await h.receive('#呱瓜提醒 2小时后 群内答疑');
    await h.tick(5 * MIN);
    assert.deepEqual(h.sent.at(-1).target, { scope: 'c2c', targetId: 'memberABC', msgId: 'msg-1' });
    assert.equal(h.sent.at(-1).extra.msg_seq, 2);
    await h.tick(115 * MIN);
    const replies = h.sent.slice(-2);
    assert.ok(replies.every(s => s.target.msgId === undefined && s.extra === undefined));
    assert.ok(replies.some(s => s.target.scope === 'group' && s.target.targetId === 'groupABC' && s.content.includes('群内答疑')));
    assert.ok(replies.some(s => s.target.scope === 'c2c' && s.target.targetId === 'memberABC' && s.content.includes('休息')));
    assert.equal(h.out.length, 0);
    assert.equal(h.calls.length, 0);
});

test('QQAccount 未绑定身份的同群引用整理有效，重新绑定后冻结旧计划', async t => {
    const h = adapter(t);
    h.bind({ users: {}, groups: {} });
    await h.receive('原始活动材料');
    await h.receive('#呱瓜任务 整理 归纳一下', 'group', true, 'ref-1');
    await h.tick();
    assert.equal(h.tasks.get('T1').spec.reference, '原始活动材料');
    await h.receive('#呱瓜任务 每小时 整理 拟议程');
    h.bind({ users: { memberABC: '33333' }, groups: { groupABC: '99999' } });
    await h.tick(60 * MIN);
    assert.equal(h.tasks.get('T2').state, 'paused');
    assert.equal(h.calls.length, 1);
    assert.equal(h.sent.length, 3);
});

test('QQAccount 本人自然提醒只出预览，NapCat 同号不能确认或接收，确认后只回原群', async t => {
    const h = adapter(t);
    await h.receive('#呱瓜 能不能过二十分钟戳我一下，该拿外卖了。', 'group', false);
    assert.equal(h.tasks.get('T1')?.state, 'draft');
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].content, /待确认/);
    await h.cmd('确认 T1', normal);
    assert.equal(h.tasks.get('T1').state, 'draft');
    await h.receive('#呱瓜任务 确认 T1', 'group', false);
    assert.equal(h.tasks.get('T1').state, 'waiting');
    await h.tick(20 * MIN);
    assert.equal(h.tasks.get('T1').state, 'done');
    assert.equal(h.calls.length, 0);
    assert.equal(h.out.length, 0);
    assert.equal(h.sent.length, 3);
    assert.equal(h.sent[2].target.scope, 'group');
    assert.equal(h.sent[2].target.targetId, 'groupABC');
    assert.match(h.sent[2].content, /该拿外卖/);
});

test('QQAccount 官方文件消息与引用，群内追问沿原入口，私聊和同号个人入口不能接管', async t => {
    const h=adapter(t);
    const urls=[];
    h.tasks.materials.fetchBytes=async url=>{ urls.push(url.href); return Buffer.from('出发地点：车站。'); };
    const files=[{filename:'行程.txt',content_type:'text/plain',url:'//multimedia.nt.qq.com.cn/attachment?sign=abc'}];
    await h.receive('', 'group', true, '', files);
    assert.equal(urls.length,0);
    await h.receive('#呱瓜文件 在哪里出发？','group',true,'ref-1');
    await h.tick();
    assert.equal(h.tasks.get('T1')?.state,'done');
    assert.match(h.calls[0].messages.at(-1).content,/出发地点/);
    assert.doesNotMatch(JSON.stringify(h.calls),/multimedia|sign=abc|memberABC/);
    assert.deepEqual(urls,['https://multimedia.nt.qq.com.cn/attachment?sign=abc']);
    await h.receive('#呱瓜任务 追问 T1 什么时候出发？');
    await h.tick();
    assert.equal(urls.length,1);
    assert.equal(h.sent.at(-1).target.targetId,'groupABC');
    await h.receive('#呱瓜任务 追问 T1 可以重发吗？','c2c');
    assert.match(h.sent.at(-1).content,/没有你的这个任务/);
    await h.cmd('追问 T1 可以重发吗？');
    assert.match(h.replies.at(-1),/没有你的这个任务/);
    await h.receive('#呱瓜文件', 'c2c', true, '', files);
    await h.tick();
    assert.equal(urls.length,2);
    assert.equal(h.sent.at(-1).target.scope,'c2c');
});
test('QQAccount 自然群总结以请求时间为界，不包含确认前后的新对话、其他任务结果及下载链接', async t => {
    const h=adapter(t);
    await h.receive('运动会改在西体育馆。');
    await h.receive('这周六早上八点集合。');
    await h.receive('#呱瓜 帮我总结最近的群聊');
    assert.equal(h.tasks.get('T1')?.state,'draft');
    assert.equal(h.calls.length,0);
    await h.receive('预览之后新说的内容不应包含。');
    await h.receive('#呱瓜任务 确认 T1');
    await h.tick();
    assert.equal(h.tasks.get('T1')?.state,'done');
    const payload=JSON.parse(h.calls[0].messages.at(-1).content);
    assert.match(payload.reference,/西体育馆[\s\S]*八点/);
    assert.doesNotMatch(payload.reference,/预览之后|#呱瓜|memberABC|qqbot_/);
    assert.equal(payload.coverage,'本群可读文字 2 条');
    assert.equal(h.sent.at(-1).target.targetId,'groupABC');
});
