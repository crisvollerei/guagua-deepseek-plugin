import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, message, turn } from './plugin-harness.mjs';
import { DAY, MIN, normal, privateChat, setup, start } from './task-fixtures.mjs';
import { commandBody, nextOccurrence, parsePlan, proposalPlan, readSchedule, taskTime } from '../guagua-task-plan.mjs';

test('北京时间按周、按天、下午、跨年、闰日和相对间隔解析', () => {
    assert.equal(taskTime(start), '2026-12-26 10:00:00');
    const cases = [
        ['明天上午九点半', '2026-12-27 09:30:00', 0],
        ['今天下午三点一刻', '2026-12-26 15:15:00', 0],
        ['后天凌晨十二点', '2026-12-28 00:00:00', 0],
        ['每天早八点', '2026-12-27 08:00:00', DAY],
        ['每日 23:59', '2026-12-26 23:59:00', DAY],
        ['每周天 8:30', '2026-12-27 08:30:00', 7 * DAY],
        ['每周六 10:00', '2027-01-02 10:00:00', 7 * DAY],
        ['每周五晚上八点', '2027-01-01 20:00:00', 7 * DAY],
        ['每晚七点三刻', '2026-12-26 19:45:00', DAY],
        ['07:00', '2026-12-27 07:00:00', 0],
        ['2028-02-29 08:35', '2028-02-29 08:35:00', 0],
        ['两个小时后', '2026-12-26 12:00:00', 0],
        ['半小时后', '2026-12-26 10:30:00', 0],
        ['每隔半个小时', '2026-12-26 10:30:00', 30 * MIN],
        ['一刻钟后', '2026-12-26 10:15:00', 0],
        ['每十分钟', '2026-12-26 10:10:00', 10 * MIN],
        ['每小时', '2026-12-26 11:00:00', 60 * MIN],
        ['每分钟', '2026-12-26 10:01:00', MIN],
        ['三十秒后', '2026-12-26 10:00:30', 0]
    ];
    for (const [label, at, every] of cases) {
        const s = readSchedule(label + '，取件', start);
        assert.equal(taskTime(s.at), at, label);
        assert.equal(s.every, every, label);
        assert.equal(s.rest, '取件');
    }
    assert.equal(nextOccurrence(start, DAY, start - 1), start);
    assert.equal(nextOccurrence(start, MIN, start + DAY), start + DAY + MIN);
    assert.equal(nextOccurrence(start, 0, start + DAY), 0);
});

test('无效定时不能变成即时模型调用，主人的短周期与普通用户限制独立', () => {
    for (const value of ['提醒 2027-02-29 9:00 取件', '提醒 2026/12/25 13:00 昨天', '提醒 今天 09:00 过去',
        '每周九 12:00 更新', '定时 提醒', '提醒 24:00 错', '提醒 12:345 错', '提醒 12:30:40 错',
        '每0小时 无效', '每半个小时后 取件', '每间隔五小时 错', '每天 取件', '今天 取件', '定时 不知道时间',
        '提醒 2分钟后', '提醒 0秒后 零', '每59秒 运行', '监控 1小时后 https://example.com', '10分钟 提醒 取件',
        '监控 每秒 https://example.com', '监控 每分钟 https://example.com 当前变化', '监控 每天25点 https://example.com', '定时 每年1月1日 提醒 新年']) {
        assert.throws(() => parsePlan(value, start), undefined, value);
    }
    assert.equal(parsePlan('每5秒 提醒 测试', start, true).every, 5000);
    assert.equal(parsePlan('提醒 5秒后 测试', start).every, 0);
    assert.equal(parsePlan('每天 08:00 简报 市场动态', start).kind, 'research');
    assert.equal(commandBody('#呱瓜定时：每天 8点 整理 今日安排'), '定时 每天 8点 整理 今日安排');
    assert.equal(commandBody('#呱瓜 任务是什么'), null);
    assert.equal(commandBody('#呱瓜 后台任务：做个计划'), '做个计划');
    assert.equal(proposalPlan('每天8点叫我起床', { kind: 'reminder', when: '每天9点', subject: '起床' }, start), null);
    assert.equal(proposalPlan('每天8点叫我起床', { kind: 'reminder', when: '每天8点', subject: '起床' }, start).every, DAY);
});

test('提醒走自动计时器，私聊只投递到原账号的原私聊，普通提醒从不触发模型', async t => {
    const h = setup(t);
    await h.send('#呱瓜提醒 30秒后 交电费', { ...normal, ...privateChat });
    await h.clock.advance(29999);
    assert.equal(h.out.length, 0);
    await h.clock.advance(1);
    await h.settle();
    assert.equal(h.tasks.get('T1').state, 'done');
    assert.deepEqual(h.out, [{ type: 'user', id: '33333', body: 'T1 · 提醒\n提醒你，交电费' }]);
    assert.equal(h.calls.length, 0);
    await h.clock.advance(DAY);
    assert.equal(h.out.length, 1);
});

test('休眠后只补发一次，仍从原计划推算下一个周期，暂停恢复和取消有效', async t => {
    const h = setup(t);
    await h.cmd('每天 10:15 提醒 取快递');
    await h.tick(4 * DAY + 25 * MIN);
    assert.equal(h.out.length, 1);
    assert.equal(taskTime(h.tasks.get('T1').due), '2026-12-31 10:15:00');
    await h.cmd('暂停 T1');
    await h.tick(2 * DAY);
    assert.equal(h.out.length, 1);
    await h.cmd('继续 T1');
    await h.tick();
    assert.equal(h.out.length + h.replies.filter(s => /提醒你/.test(s)).length, 2);
    assert.equal(taskTime(h.tasks.get('T1').due), '2027-01-02 10:15:00');
    await h.cmd('取消 T1');
    await h.tick(DAY);
    assert.equal(h.tasks.get('T1').state, 'cancelled');
    assert.equal(h.tasks.get('T1').runs, 2);
});

test('普通用户同时到期的重复工作每次只启动一项，慢任务结束后不会重叠或补跑一串', async t => {
    const gate = deferred();
    const h = setup(t, { response: (_, n) => n === 1 ? gate.promise : message('第二份') });
    await h.cmd('每2分钟 整理 第一份', normal);
    h.clock.time += MIN;
    await h.cmd('每分钟 整理 第二份', normal);
    const running = h.tick(MIN);
    await turn();
    assert.equal(h.calls.length, 1);
    await h.tick(2 * MIN);
    assert.equal(h.calls.length, 1);
    gate.resolve(message('第一份'));
    await running;
    await h.tick();
    assert.equal(h.calls.length, 2);
    assert.equal(h.tasks.get('T1').due, start + 6 * MIN);
    assert.equal(h.tasks.get('T2').due, start + 5 * MIN);
    await h.tick(MIN - 1);
    assert.equal(h.calls.length, 2);
    await h.tick(1);
    assert.equal(h.calls.length, 3);
});

test('固定时刻监控先建立基准，首次定时检查沿用用户指定的时钟', async t => {
    let content = '第一次';
    const h = setup(t, { http: { post: async () => ({ data: { content } }) } });
    await h.send('#呱瓜监控 每天早八点 https://example.com');
    await h.tick();
    assert.equal(h.out.length, 0);
    assert.equal(taskTime(h.tasks.get('T1').due), '2026-12-27 08:00:00');
    content = '第二次';
    await h.tick(22 * 60 * MIN);
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /第二次/);
    assert.equal(taskTime(h.tasks.get('T1').due), '2026-12-28 08:00:00');
});

test('按正文变化提醒只存摘要哈希，忽略空白，不消耗模型调用', async t => {
    let content = '公告\n旧正文   ABC';
    const h = setup(t, { http: { post: async () => ({ data: { content } }) } });
    await h.cmd('监控 每30分钟 https://example.com/news');
    await h.tick();
    assert.equal(h.out.length, 0);
    assert.doesNotMatch(JSON.stringify(h.saved()), /旧正文/);
    content = '  公告\n\n旧正文 ABC\n';
    await h.tick(30 * MIN);
    assert.equal(h.out.length, 0);
    content += '新正文 DEF\n';
    await h.tick(30 * MIN);
    assert.equal(h.out.length, 1);
    assert.match(h.out[0].body, /新正文 DEF/);
    assert.doesNotMatch(h.out[0].body, /旧正文/);
    await h.tick(30 * MIN);
    assert.equal(h.out.length, 1);
    assert.equal(h.calls.length, 0);
});

test('关键词仅首次匹配或消失后重新出现时触发，暂停期间不读网页', async t => {
    let reads = 0, content = '名额开放';
    const h = setup(t, { http: { post: async () => { reads++; return { data: { content } }; } } });
    await h.cmd('监控 每分钟 https://example.com 关键词 名额开放');
    await h.tick();
    assert.equal(h.out.length, 1);
    content += '，直接报名';
    await h.tick(MIN);
    assert.equal(h.out.length, 1);
    content = '已满';
    await h.tick(MIN);
    content = '名额开放';
    await h.tick(MIN);
    assert.equal(h.out.length, 2);
    await h.cmd('暂停 T1');
    await h.tick(MIN);
    assert.equal(reads, 4);
    assert.equal(h.calls.length, 0);
});

test('条件监控只在网页有变化时判断，必须核出原句才通知，失败保留上次基准', async t => {
    let content = '暂未公布';
    const h = setup(t, { http: { post: async () => ({ data: { content } }) }, response: (_, n) => {
        if (n === 1) return message({ matched: false, evidence: '' });
        return message({ matched: true, evidence: n === 2 ? '捏造的证据' : '周五开放' });
    } });
    await h.cmd('监控 每分钟 https://example.com 条件 明确开放时间');
    await h.tick();
    const baseline = h.tasks.get('T1').snapshot;
    await h.tick(MIN);
    assert.equal(h.calls.length, 1);
    content = '周五开放报名';
    await h.tick(MIN);
    assert.deepEqual(h.tasks.get('T1').snapshot, baseline);
    assert.doesNotMatch(JSON.stringify(h.out), /捏造/);
    await h.tick(MIN);
    assert.equal(h.tasks.get('T1').failures, 0);
    assert.match(h.out.at(-1).body, /监控条件已满足\n周五开放/);
    assert.doesNotMatch(JSON.stringify(h.saved().jobs), /周五开放报名/);
    await h.tick(MIN);
    assert.equal(h.calls.length, 3);
});

test('定期任务连续失败只发首次失败与暂停通知，暂停后不能无限重试，继续后可恢复', async t => {
    let content = '';
    const h = setup(t, { http: { post: async () => ({ data: { content } }) } });
    await h.cmd('监控 每分钟 https://example.com');
    await h.tick();
    await h.tick(MIN);
    await h.tick(2 * MIN);
    assert.equal(h.tasks.get('T1').state, 'paused');
    assert.equal(h.out.length, 2);
    assert.match(h.out.at(-1).body, /连续失败/);
    await h.tick(DAY);
    assert.equal(h.tasks.get('T1').runs, 3);
    content = '正常页';
    await h.cmd('恢复 T1');
    await h.tick();
    assert.equal(h.tasks.get('T1').failures, 0);
    assert.equal(h.tasks.get('T1').state, 'waiting');
});

test('页面通知不把正文里陌生链接和 CQ 当成通知内容发送，页面未变仍保留节选提示', async t => {
    let content = '公告\n' + '原内容'.repeat(5000);
    const h = setup(t, { http: { post: async () => ({ data: { content } }) } });
    await h.cmd('监控 每分钟 https://example.org/news');
    await h.tick();
    await h.tick(MIN);
    assert.match(h.tasks.get('T1').note, /节选/);
    content = '新增 https://others.example.org/path [CQ:at,qq=all]\n' + content;
    await h.tick(MIN);
    assert.match(h.out[0].body, /新增.*未核实链接已省略/);
    assert.match(h.out[0].body, /https:\/\/example\.org\/news/);
    assert.doesNotMatch(h.out[0].body, /others\.example|\[CQ:/);
});
