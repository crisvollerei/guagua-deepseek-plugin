// 48 小时虚拟时钟，实际读写隔离任务文件。所有模型、网页、群发送均由本地测试夹具代替。
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { message } from './plugin-harness.mjs';
import { setup, start, MIN, normal } from './task-fixtures.mjs';

test('两天混合任务、自然日志合并和多次重启，不重复投递，不丢日程', async t => {
    let pageReads = 0;
    const h = setup(t, { response: () => message('当小时的简报[S1]'), http: { post: async () => {
        pageReads++;
        return { data: { content: '公开页面的有效文字' } };
    } } });
    await h.cmd('每2分钟 提醒 泡茶', normal);
    await h.cmd('每5分钟 提醒 看窗外', { ...normal, user_id: 44444 });
    await h.cmd('每小时 调研 https://example.org/notice');
    await h.cmd('监控 每30分钟 https://example.org/record');
    await h.tick();
    let service = h.tasks, restarts = 0, merges = 0;
    const seen = new Set(), counts = { T1: 0, T2: 0, T3: 0 };
    for (let minute = 1; minute <= 48 * 60; minute++) {
        const beforeRows = service.store.rows, before = h.out.length;
        await h.tick(MIN, service);
        if (service.store.rows < beforeRows) merges++;
        assert.ok(!service.store.blocked);
        for (const { body, type, id } of h.out.slice(before)) {
            const key = body.split(' ')[0];
            assert.ok(Object.hasOwn(counts, key));
            assert.equal(type, 'group');
            assert.equal(id, '99999');
            assert.equal(minute % ({ T1: 2, T2: 5, T3: 60 })[key], 0);
            assert.ok(!seen.has(key + minute));
            seen.add(key + minute);
            counts[key]++;
        }
        // 在同一时刻重新装载，立即再调度一次，检查上轮不会重发。
        if (minute % 173 === 0 || minute === 2880) {
            const delivered = h.out.length;
            const expected = JSON.stringify(service.jobs);
            service = h.restart({}, service);
            restarts++;
            assert.equal(JSON.stringify(service.jobs), expected);
            await service.tick();
            assert.equal(h.out.length, delivered);
            assert.ok(!service.store.blocked);
        }
    }
    assert.deepEqual(counts, { T1: 1440, T2: 576, T3: 48 });
    assert.equal(service.get('T4').runs, 97);
    assert.equal(h.calls.length, 48);
    assert.equal(pageReads, 145);
    assert.equal(h.clock.time, start + 2880 * MIN);
    assert.equal(service.store.data.next, 5);
    assert.equal(Object.keys(service.store.data.receipts).length, 0);
    assert.ok(merges >= 12);
    assert.ok(fs.existsSync(service.store.file + '.bak'));
    await service.handle(h.event('续建', normal), '整理 重启后冷却仍在');
    assert.match(h.replies.at(-1), /一分钟/);
    await service.handle(h.event('主人'), '提醒 1小时后 下一项');
    assert.equal(h.saved().jobs.at(-1).id, 'T5');
    t.diagnostic(JSON.stringify({ hours: 48, delivered: h.out.length, restarts, merges, pageReads, modelCalls: h.calls.length }));
});
