import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { MemoryService, sessionKey } from '../guagua-memory.mjs';
import { deferred, message, pluginHarness, profile, quotedHarness, turn } from './plugin-harness.mjs';

const key = '12345:group:99999';
const otherKey = 'qqbot_200:group:99999';
const rows = (count, start = 0) => Array.from({ length: count }, (_, i) => ({ role: 'user', content: `发言${start + i}` }));
const truncated = () => ({ ...message('半截结果严禁采纳', 'length'), usage: { prompt_tokens: 701, completion_tokens: 768 } });

function fixture(t, answer) {
    const h = pluginHarness(t);
    h.api.memory.dispose();
    let time = Date.parse('2026-12-17T08:52:00Z');
    const calls = [], logs = [];
    const log = line => logs.push(line);
    const options = { directory: h.root, now: () => time, getProfile: () => profile, logger: { info: log, warn: log, error: log },
        complete: async (params, task, signal) => {
            const input = JSON.parse(params.messages[1].content);
            calls.push({ input, params, task, signal });
            return answer(input, calls.length);
        } };
    let service = new MemoryService(options);
    t.after(() => service.dispose());
    return {
        calls, logs, get service() { return service; }, get store() { return service.store; },
        get session() { return service.store.data.sessions[key]; },
        advance(ms = 15000) { time += ms; },
        async tick(ms = 15000) { time += ms; await service.tick(); },
        restart() { service.dispose(); service = new MemoryService(options); },
    };
}

const nearLimit = '原定周六集合。' + '旧'.repeat(591) + '。';
const verbose = '群内讨论了行程。'.repeat(80) + '发起人已更正为周日集合。';

function legacyBacklog(f) {
    const queue = rows(43);
    const now = f.store.now();
    f.store.queueSummary(key, queue);
    f.store.change(data => {
        const s = data.sessions[key];
        s.summary = nearLimit;
        s.summaryFailures = 303;
        s.summaryRetryAt = now + 1800000;
        s.summaryProgress = queue.map((row, i) => ({
            source: createHash('sha256').update(JSON.stringify(row)).digest('hex').slice(0, 24),
            limit: 1, partSize: 750, singleFailures: 8, reductions: 8,
            deferred: true, deferredSince: now - 86400000, retryAt: now + (i - 30) * 60000
        }));
        s.preferFreshSummary = true;
    });
    f.restart();
}

for (const ignoreLimit of [false, true]) {
    test(`旧队列 599 字、43 条、连续失败 303 次，${ignoreLimit ? '模型持续超长' : '压缩后正常'}仍可清空`, async t => {
        const f = fixture(t, input => {
            if (ignoreLimit || input.previousSummary.length >= 500) {
                return { ...message(verbose), usage: { prompt_tokens: 659, completion_tokens: 448, total_tokens: 1107 } };
            }
            return message('发起人已更正为周日集合。');
        });
        assert.equal(nearLimit.length, 599);
        legacyBacklog(f);
        await f.tick();
        assert.equal(f.calls[0].input.messages.length, 0);
        assert.equal(f.session.summary, nearLimit);
        assert.deepEqual(f.session.pendingSummary, rows(43));
        assert.ok(f.session.summaryCompression.text.length <= 450);
        f.restart();
        for (let i = 0; i < 10 && f.session.pendingSummary.length; i++) {
            await f.tick();
            if (i === 0) f.restart();
        }
        assert.equal(f.session.pendingSummary.length, 0);
        assert.equal(f.session.summaryFailures, undefined);
        assert.equal(f.session.summaryRewrite, undefined);
        assert.equal(f.session.summaryProgress, undefined);
        assert.equal(f.calls.length, ignoreLimit ? 8 : 7);
        assert.deepEqual(f.calls.flatMap(c => c.input.messages), rows(43));
        assert.ok(f.calls.filter(c => c.input.messages.length).every(c => c.input.earlierBackfill && c.input.messages.length <= 8));
        assert.ok(f.session.summaryArchive.some(a => a.text === nearLimit));
        assert.ok(f.session.summary.length <= 600);
        assert.match(f.session.summary, /更正为周日集合/);
        assert.match(f.logs.join('\n'), /输出token=448.*finish=stop 返回字符=\d+ 本地压缩=是/);
        assert.doesNotMatch(f.logs.join('\n'), /发起人|群内讨论|原定周六/);
    });
}

test('完整超长结果单独改写，重启后只带草稿，新消息不会被一并消费，写盘失败仅补写', async t => {
    const f = fixture(t, (_, n) => n === 1 ? message(verbose) : message('集合改为周日。'));
    f.store.queueSummary(key, rows(8));
    f.store.change(data => { data.sessions[key].summary = '原定周六'; });
    await f.tick();
    assert.equal(f.session.summaryRewrite.text, verbose);
    assert.equal(f.session.summary, '原定周六');
    assert.deepEqual(f.session.pendingSummary, rows(8));
    f.store.queueSummary(key, rows(1, 8));
    f.restart();
    const write = f.store.write;
    f.store.write = () => { throw Error('模拟磁盘故障'); };
    await f.tick();
    assert.deepEqual(f.calls[1].input, { previousSummary: verbose, messages: [] });
    assert.deepEqual(f.session.pendingSummary, rows(9));
    f.store.write = write;
    await f.tick(60000);
    f.restart();
    assert.equal(f.calls.length, 2);
    assert.equal(f.session.summary, '集合改为周日。');
    assert.deepEqual(f.session.pendingSummary, rows(1, 8));
});

test('持续超长时只抽取完整草稿，改写中的截断内容不入库，模型恢复后退出本地压缩', async t => {
    const f = fixture(t, (_, n) => n === 2 ? truncated() : n === 4 ? message('新结论') : message(verbose));
    f.store.queueSummary(key, rows(48));
    await f.tick();
    await f.tick();
    assert.equal(f.session.pendingSummary.length, 28);
    assert.ok(f.session.summaryArchive.some(a => a.text === verbose));
    assert.match(f.session.summary, /更正为周日/);
    assert.doesNotMatch(JSON.stringify(f.session), /半截结果/);
    f.restart();
    await f.tick();
    assert.equal(f.session.pendingSummary.length, 8);
    await f.tick();
    assert.equal(f.session.summary, '新结论');
    assert.equal(f.session.summaryPreferLocal, undefined);
});

test('原文被修订后，重启丢弃过时草稿，改写进行时重置也不会回写', async t => {
    const gate = deferred();
    const f = fixture(t, (_, n) => n < 3 ? message(verbose) : gate.promise);
    f.store.queueSummary(key, rows(8));
    await f.tick();
    f.store.change(data => { data.sessions[key].pendingSummary[0].content = '已修订'; });
    f.restart();
    await f.tick();
    assert.equal(f.calls[1].input.messages[0].content, '已修订');
    const running = f.tick();
    assert.equal(f.calls[2].input.previousSummary, verbose);
    f.service.reset({ self_id: 12345, group_id: 99999 });
    gate.resolve(message('已重置，禁止写入'));
    await running;
    assert.equal(f.session, undefined);
});

test('旧积压的首次压缩遇到 503 时保留恢复机会，第二次截断仅用旧文压缩，绝不采用残文', async t => {
    const f = fixture(t, (_, n) => {
        if (n === 1) throw Object.assign(Error('服务不可用'), { status: 503 });
        return n === 2 ? truncated() : message('会议时间未定。');
    });
    legacyBacklog(f);
    await f.tick();
    f.restart();
    await f.tick(59000);
    assert.equal(f.calls.length, 1);
    await f.tick(1000);
    assert.equal(f.calls[1].input.messages.length, 0);
    assert.equal(f.session.summary, nearLimit);
    assert.equal(f.session.pendingSummary.length, 43);
    assert.doesNotMatch(JSON.stringify(f.session), /半截结果/);
    for (let i = 0; i < 6; i++) await f.tick();
    assert.equal(f.session.pendingSummary.length, 0);
    assert.deepEqual(f.calls.flatMap(c => c.input.messages), rows(43));
});

test('单独改写碰到限流，重启仍按时重试草稿，不重新请求原文', async t => {
    const f = fixture(t, (_, n) => {
        if (n === 2) throw Object.assign(Error('请求过快'), { status: 429 });
        return message(n === 1 ? verbose : '合并完成。');
    });
    f.store.queueSummary(key, rows(8));
    await f.tick();
    await f.tick();
    f.restart();
    await f.tick(59000);
    assert.equal(f.calls.length, 2);
    assert.equal(f.session.summaryRewrite.text, verbose);
    await f.tick(1000);
    assert.deepEqual(f.calls[2].input, f.calls[1].input);
    assert.equal(f.session.summary, '合并完成。');
    assert.deepEqual(f.calls.flatMap(c => c.input.messages), rows(8));
});

test('连续无标点长句保留整份草稿，节选不会切开 emoji，也不影响下一批', async t => {
    const body = '🐸'.repeat(401);
    const f = fixture(t, () => message(body));
    f.store.queueSummary(key, rows(40));
    for (let i = 0; i < 3; i++) await f.tick();
    assert.equal(f.session.pendingSummary.length, 0);
    assert.ok(f.session.summaryArchive.some(a => a.text === body));
    assert.match(f.session.summary, /^【长句节选，仅作话题线索】🐸+…🐸+$/u);
    assert.ok(f.session.summary.length <= 600);
});

test('已知 429 退避不因重启或旧摘要接近上限被绕过', async t => {
    const f = fixture(t, () => message('不应调用'));
    legacyBacklog(f);
    f.store.change(data => { data.sessions[key].summaryLastFailure = '429'; });
    f.restart();
    await f.tick(1700000);
    assert.equal(f.calls.length, 0);
    assert.equal(f.session.pendingSummary.length, 43);
});

test('旧长摘要和连续截断：逐次缩批、扩大预算，重启后从原批继续，日志可核对实际用量', async t => {
    const f = fixture(t, (_, n) => n < 4 ? truncated() : message('上次未确定出发时间。'));
    const previous = '旧的摘要'.repeat(375);
    f.store.queueSummary(key, rows(20));
    f.store.change(data => { data.sessions[key].summary = previous; });
    for (let i = 0; i < 3; i++) {
        await f.tick();
        assert.equal(f.session.summary, previous);
        assert.deepEqual(f.session.pendingSummary, rows(20));
        f.restart();
        await f.service.tick();
        assert.equal(f.calls.length, i + 1);
    }
    await f.tick(60000);
    assert.deepEqual(f.calls.map(c => c.input.messages.length), [20, 10, 0, 5]);
    assert.deepEqual(f.calls.map(c => c.params.max_tokens), [1024, 1280, 1536, 1536]);
    assert.ok(f.calls.every(c => c.params.thinking.type === 'disabled' && c.input.previousSummary === previous && c.task === 'summary'));
    assert.equal(f.session.summary, '上次未确定出发时间。');
    assert.deepEqual(f.session.pendingSummary, rows(15, 5));
    assert.match(f.logs[0], /会话=12345:group:99999 批次=\w+ 待处理=20 本批=20.*输入token=701 输出token=768.*finish=length.*MODEL_OUTPUT_TRUNCATED.*缩批至10条/);
    assert.match(f.logs.at(-1), /摘要完成.*剩余=15/);
    assert.doesNotMatch(f.logs.join('\n'), /旧的摘要|发言0|半截结果/);
});

test('旧摘要单独压缩后暂存，跨重启合并完成前仍保留旧摘要和完整队列', async t => {
    const original = '重要旧话题'.repeat(290);
    const f = fixture(t, input => {
        if (!input.messages.length) return message('旧话题仍未决定');
        if (input.previousSummary === original) return truncated();
        return message('旧话题已决定');
    });
    f.store.queueSummary(key, rows(8));
    f.store.change(data => { data.sessions[key].summary = original; });
    await f.tick();
    await f.tick();
    await f.tick();
    f.restart();
    assert.deepEqual(f.session.pendingSummary, rows(8));
    assert.equal(f.session.summary, original);
    assert.equal(f.session.summaryCompression.text, '旧话题仍未决定');
    await f.tick();
    assert.equal(f.session.summary, '旧话题已决定');
    assert.equal(f.calls[3].input.previousSummary, '旧话题仍未决定');
    assert.equal(f.session.summaryCompression, undefined);
    for (let i = 0; i < 4; i++) await f.tick();
    assert.equal(f.session.pendingSummary.length, 0);
});

test('短摘要连续四次截断也不消费原文，缩小至两条后能合并全部任务', async t => {
    const f = fixture(t, (_, n) => n <= 4 ? truncated() : message('摘要完成'));
    f.store.queueSummary(key, rows(20));
    for (let n = 0; n < 4; n++) {
        await f.tick();
        assert.deepEqual(f.session.pendingSummary, rows(20));
    }
    for (let i = 0; i < 10 && f.session.pendingSummary.length; i++) await f.tick();
    assert.deepEqual(f.calls.slice(0, 5).map(c => c.input.messages.length), [20, 10, 5, 3, 2]);
    assert.deepEqual(f.calls.slice(4).flatMap(c => c.input.messages), rows(20));
    assert.equal(f.session.pendingSummary.length, 0);
});

test('一条异常消息不能阻止同会话后续消息，重启后仍能补录且带较早标识', async t => {
    let broken = true;
    const f = fixture(t, input => broken && input.messages.some(m => m.content === '发言0') ? truncated() : message('最新已改期为周日'));
    f.store.queueSummary(key, rows(8));
    for (let i = 0; i < 12; i++) await f.tick();
    assert.deepEqual(f.session.pendingSummary, rows(1));
    assert.equal(f.session.summary, '最新已改期为周日');
    assert.ok(f.logs.some(line => line.includes('单条延后')));
    assert.deepEqual(f.calls.filter(c => c.input.messages[0].content !== '发言0').flatMap(c => c.input.messages), rows(7, 1));
    const previousCalls = f.calls.length;
    f.restart();
    await f.tick();
    assert.equal(f.calls.length, previousCalls);
    broken = false;
    await f.tick(300000);
    assert.equal(f.calls.at(-1).input.earlierBackfill, true);
    assert.equal(f.calls.at(-1).input.previousSummary, '最新已改期为周日');
    assert.deepEqual(f.session.pendingSummary, []);
    assert.equal(f.session.summaryProgress, undefined);
    assert.equal(f.session.summaryRetryAt, 0);
});

test('超长回复切到表情边界，跨重启逐段读完，失败前的草稿和完整原文可恢复', async t => {
    const f = fixture(t, (_, n) => n === 2 ? truncated() : message(`已处理到第${n}次`));
    const long = '长'.repeat(2999) + '🐈' + '继续讨论'.repeat(1811) + '尾部确定为周五';
    const delivery = { id: 'long-reply', history: [long] };
    f.store.recordReply(key, delivery, '问题', 1, { userId: '33333' });
    assert.equal(f.store.history(key, 1).at(-1).content.length, 3500);
    f.store.appendHistory(key, rows(2), 1);
    f.store.change(data => { data.sessions[key].summary = '旧摘要'; });
    await f.tick(600000); // 问题单独处理，后续为长回复。
    assert.equal(f.session.pendingSummary[0].content, long);
    await f.tick();
    assert.equal(f.session.summary, '已处理到第1次');
    f.restart();
    await f.tick();
    assert.equal(f.session.summary, '已处理到第1次');
    assert.equal(f.session.pendingSummary[0].content, long);
    const offset = f.session.summaryProgress[0].offset;
    assert.ok(offset > 0 && offset < long.length);
    f.restart();
    for (let i = 0; i < 20 && f.session.pendingSummary.length; i++) await f.tick();
    assert.equal(f.calls[3].input.fragmentSummary, '已处理到第3次');
    assert.equal(f.calls.at(-1).input.previousSummary, '已处理到第1次');
    assert.equal(f.calls[3].input.messages[0].fragment.start, offset);
    assert.deepEqual(f.session.pendingSummary, []);
    const chunks = f.calls.slice(2).map(c => c.input.messages[0]);
    assert.ok(chunks.every(m => m.content.length <= 3000 && m.content.isWellFormed() && m.replyToUserId === '33333' && !m.replyId));
    assert.equal(chunks.map(m => m.content).join(''), long);
    assert.equal(f.session.summary, `已处理到第${f.calls.length}次`);
});

test('分段期间续发改写原文，从首段重新压缩，旧草稿不可提交', async t => {
    const f = fixture(t, (_, n) => message(`草稿${n}`));
    const delivery = { id: 'reply', history: ['长'.repeat(4000)] };
    f.store.recordReply(key, delivery, '问', 1);
    f.store.appendHistory(key, rows(2), 1);
    await f.tick(600000);
    await f.tick();
    assert.equal(f.session.summaryProgress[0].offset, 3000);
    delivery.history.push('续发尾部');
    f.store.recordReply(key, delivery, '问', 1);
    await f.tick();
    assert.equal(f.calls.at(-1).input.messages[0].fragment.start, 0);
    assert.equal(f.calls.at(-1).input.fragmentSummary, undefined);
    await f.tick();
    assert.match(f.calls.at(-1).input.messages[0].content, /续发尾部/);
    assert.equal(f.session.pendingSummary.length, 0);
});

test('持续积压和双入口并存：按会话轮转，正常负载下没有重复、遗漏和跨群输入', async t => {
    const f = fixture(t, input => message(input.messages[0].content.startsWith('官方') ? '官方摘要' : '群摘要'));
    f.store.queueSummary(key, rows(500));
    f.store.queueSummary(otherKey, rows(8).map(row => ({ ...row, content: '官方' + row.content })));
    for (let i = 0; i < 50; i++) {
        f.store.queueSummary(key, rows(10, 500 + i * 10));
        await f.tick();
        if (i === 1) assert.equal(f.store.data.sessions[otherKey].summary, '官方摘要');
        if (i === 24) f.restart();
    }
    await f.tick(600000);
    assert.equal(f.session.pendingSummary.length, 0);
    assert.equal(f.calls.length, 51);
    const regular = f.calls.filter(c => c.input.messages[0].content.startsWith('发言'));
    assert.deepEqual(regular.flatMap(c => c.input.messages), rows(1000));
    assert.ok(regular.every(c => c.params.max_tokens === 768 && c.input.previousSummary !== '官方摘要'));
});

test('持续网络失败不会清理过期队列或影响长期事实，退避封顶，恢复完成后重新计算会话保留期', async t => {
    let offline = true;
    const f = fixture(t, () => {
        if (offline) throw Object.assign(new Error('暂时不可用'), { status: 503 });
        return message('恢复完成');
    });
    f.store.queueSummary(key, rows(8));
    f.store.change(data => {
        data.sessions[key].summary = '有效摘要';
        f.store.addTo(data, { type: 'fact', subjectId: '33333', status: 'confirmed', scope: { kind: 'person' }, content: '有猫', source: {} });
    });
    const records = structuredClone(f.store.data.records);
    for (const minutes of [1, 2, 4, 8, 16, 30, 30]) {
        await f.service.tick();
        assert.equal(f.session.summaryRetryAt - f.store.now(), minutes * 60000);
        assert.equal(f.session.summary, '有效摘要');
        f.advance(minutes * 60000);
    }
    f.restart();
    f.advance(9 * 86400000);
    f.store.cleanup();
    assert.deepEqual(f.session.pendingSummary, rows(8));
    offline = false;
    await f.tick();
    assert.equal(f.session.summary, '恢复完成');
    await f.tick(8 * 86400000);
    assert.equal(f.session, undefined);
    assert.deepEqual(f.store.data.records, records);
});

test('写盘失败仅补写结果，跨重启可从原文恢复，重复写入故障不重复计费', async t => {
    const f = fixture(t, () => message('将要提交的摘要'));
    f.store.queueSummary(key, rows(8));
    const originalWrite = f.store.write;
    f.store.write = () => { throw Error('模拟磁盘写失败'); };
    await f.tick();
    await f.tick(60000);
    f.store.write = originalWrite;
    assert.deepEqual(f.session.pendingSummary, rows(8));
    assert.match(f.logs.join(' '), /保存失败/);
    assert.deepEqual(JSON.parse(readFileSync(f.store.file, 'utf8')).sessions[key].pendingSummary, rows(8));
    await f.tick(60000);
    f.restart();
    assert.equal(f.session.summary, '将要提交的摘要');
    assert.equal(f.session.pendingSummary.length, 0);
    assert.equal(f.calls.length, 1);
});

test('外部编辑和并发入队不丢失，迟到失败不会覆盖新摘要或施加退避', async t => {
    const answer = deferred();
    const f = fixture(t, (_, n) => n === 1 ? answer.promise : message('将要提交的摘要'));
    f.store.queueSummary(key, rows(8));
    const running = f.service.processSummary(key);
    await f.service.processSummary(key);
    assert.equal(f.calls.length, 1);
    const newer = JSON.parse(readFileSync(f.store.file, 'utf8'));
    newer.sessions[key].summary = '其他写入者的新摘要';
    writeFileSync(f.store.file, JSON.stringify(newer));
    answer.resolve(truncated());
    await running;
    assert.equal(f.session.summary, '其他写入者的新摘要');
    assert.equal(f.session.summaryRetryAt, 0);
    const next = f.service.processSummary(key);
    f.store.queueSummary(key, rows(2, 8));
    await next;
    f.restart();
    await f.tick();
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.session.pendingSummary, rows(2, 8));
    assert.equal(f.session.summary, '将要提交的摘要');
});

test('长消息最后一段反复截断，后续更正先完成，重启后旧片段依据最新摘要补录', async t => {
    let broken = true;
    const f = fixture(t, input => {
        const row = input.messages[0];
        if (!row.fragment) return message('后来更正为周日');
        if (!row.fragment.start) return message('长消息前半段要点');
        if (broken) return truncated();
        return message('长消息和周日更正均已处理');
    });
    const long = '长'.repeat(3200);
    f.store.queueSummary(key, [{ content: long }, ...rows(7)]);
    for (let i = 0; i < 4; i++) await f.tick();
    assert.equal(f.session.summary, '后来更正为周日');
    assert.equal(f.session.pendingSummary.length, 1);
    f.restart();
    f.store.queueSummary(key, [{ content: '零星新消息' }]);
    await f.tick();
    assert.equal(f.calls.length, 4);
    broken = false;
    await f.tick(300000);
    const input = f.calls.at(-1).input;
    assert.equal(input.earlierBackfill, true);
    assert.equal(input.fragmentSummary, '长消息前半段要点');
    assert.equal(input.previousSummary, '后来更正为周日');
    assert.equal(input.messages[0].fragment.start, 3000);
    assert.equal(f.session.summary, '长消息和周日更正均已处理');
    assert.equal(f.session.pendingSummary.length, 1);
});

test('全局一直截断时限制调用频率，恢复后处理全部延后消息，不丢弃任何原文', async t => {
    let broken = true;
    const f = fixture(t, () => broken ? truncated() : message('已恢复'));
    f.store.queueSummary(key, rows(100));
    for (let i = 0; i < 240; i++) await f.tick();
    assert.deepEqual(f.session.pendingSummary, rows(100));
    assert.ok(f.calls.length < 30, `一小时请求了 ${f.calls.length} 次`);
    assert.ok(f.session.summaryRetryAt - f.store.now() <= 1800000);
    f.restart();
    broken = false;
    const failedCalls = f.calls.length;
    for (let i = 0; i < 200 && f.session.pendingSummary.length; i++) await f.tick(60000);
    const recovered = f.calls.slice(failedCalls).flatMap(call => call.input.messages.map(m => m.content));
    assert.deepEqual(recovered.sort(), rows(100).map(m => m.content).sort());
    assert.equal(f.session.pendingSummary.length, 0);
});

test('摘要等待时有界补入最近原话，隔离引用、其他入口和零上下文，成功后停止补入', async t => {
    const h = quotedHarness(t);
    const { memory } = h.api;
    const regular = h.event('#呱瓜 继续上次的话题');
    assert.equal(sessionKey(regular), key);
    memory.store.queueSummary(key, [...rows(8), { role: 'user', content: 'userid:33333\n发言内容:<user_msg>鹿角'.padEnd(6000, '甲') + '尾端</user_msg>' },
        { role: 'assistant', content: '上次的答复', replyToUserId: '33333' }]);
    memory.store.queueSummary(otherKey, [{ content: '另一个入口' }]);
    memory.store.change(data => { data.sessions[key].summary = '旧摘要有效'; });
    memory.complete = async () => truncated();
    await memory.processSummary(key);
    await h.instance.chat(regular);
    const context = h.calls[0].messages[0].content;
    assert.match(context, /旧摘要有效.*鹿角.*尾端.*上次的答复.*33333/s);
    assert.doesNotMatch(context, /发言0|另一个入口|半截结果|甲{300}/);
    await h.receive(h.follow('这是什么意思'));
    assert.doesNotMatch(JSON.stringify(h.calls[1].messages), /鹿角|旧摘要有效|上次的答复/);
    h.redis.set('deepseekJS:maxLength', '0');
    await h.instance.chat(h.event('#呱瓜 关闭历史后'));
    assert.doesNotMatch(JSON.stringify(h.calls[2].messages), /鹿角|旧摘要有效|上次的答复/);
    memory.complete = async () => message('完成合并');
    memory.now = memory.store.now = () => Date.now() + 60000;
    for (let n = 0; n < 10 && memory.store.data.sessions[key].pendingSummary.length; n++) await memory.processSummary(key);
    assert.deepEqual(memory.store.pendingContext(key, 3), []);
    assert.equal(memory.store.data.sessions[key].summary, '完成合并');
});

test('慢提醒不挡住下一轮摘要，卸载时取消请求并拒绝旧实例回写', async t => {
    const wait = deferred(), request = deferred();
    const f = fixture(t, (_, n) => n === 1 ? request.promise : message('新版重试成功'));
    f.service.notifyPending = () => wait.promise;
    const busy = f.service.tick();
    f.store.queueSummary(key, rows(8));
    const second = f.service.tick();
    assert.equal(f.calls.length, 1);
    f.restart();
    assert.equal(f.calls[0].signal.aborted, true);
    await second;
    await f.tick();
    request.resolve(message('迟到的旧版结果'));
    wait.resolve();
    await busy;
    f.restart();
    assert.equal(f.session.summary, '新版重试成功');
    assert.deepEqual(f.session.pendingSummary, []);
});

test('请求一直挂起时到达截止时间释放调度，迟到结果不覆盖已恢复的会话', async t => {
    const stuck = deferred();
    const f = fixture(t, (_, n) => n === 1 ? stuck.promise : message('正常完成'));
    f.store.queueSummary(key, rows(8));
    f.store.queueSummary(otherKey, rows(8));
    let expire;
    const timer = t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
        assert.equal(ms, 75000);
        expire = fn;
        return { unref() {} };
    });
    const running = f.service.processSummary(key);
    timer.mock.restore();
    f.advance(75000);
    expire();
    await running;
    assert.ok(f.calls[0].signal.aborted);
    assert.match(f.logs[0], /SUMMARY_TIMEOUT.*60s/);
    assert.deepEqual(f.session.pendingSummary, rows(8));
    await f.tick();
    assert.equal(f.store.data.sessions[otherKey].summary, '正常完成');
    await f.tick(60000);
    stuck.resolve(message('超时后才返回'));
    await turn();
    assert.equal(f.session.summary, '正常完成');
    assert.equal(f.session.pendingSummary.length, 0);
});

test('摘要截断期间，聊天仍可提取独立长期事实，按原说话人和来源召回到下一轮', async t => {
    const fact = '我养了一只猫叫豆包';
    const h = pluginHarness(t, { extraction: params => {
        const { messages } = JSON.parse(params.messages[1].content);
        return message({ memories: messages.filter(row => row.text.includes(fact)).map(row => ({
            type: 'entity', userid: row.speakerId, scope: 'global', assertion: 'affirmed', content: fact,
            entity: { name: '豆包', kind: '猫', relation: '宠物' }, claim: { field: 'ownership', value: '豆包' },
            source_id: row.id, evidence: fact,
        })) });
    } });
    const { memory } = h.api;
    const normal = memory.complete;
    memory.complete = (params, task, signal) => task === 'summary' ? truncated() : normal(params, task, signal);
    memory.store.queueSummary(key, rows(8));
    const original = h.event(`#呱瓜 ${fact}`);
    await Promise.all([memory.processSummary(key), h.dispatch(original)]);
    for (let i = 0; i < 20 && memory.extracting; i++) await turn();
    const saved = memory.store.data.records.find(row => row.entity?.name === '豆包');
    assert.equal(saved?.subjectId, '33333');
    assert.equal(saved.source.messageId, `${key}:${original.message_id}`);
    assert.equal(memory.store.data.intakeLog[saved.source.messageId].state, 'stored');
    assert.equal(memory.store.data.sessions[key].pendingSummary.length, 8);
    await h.dispatch(h.event('#呱瓜 我养的猫叫什么？'));
    const prompt = h.calls.at(-1).messages[0].content;
    assert.match(prompt, /豆包/);
    assert.doesNotMatch(prompt, /半截结果/);
    assert.ok(memory.store.data.sessions[key].recalls.at(-1).records.some(r => r.id === saved.id));
});
