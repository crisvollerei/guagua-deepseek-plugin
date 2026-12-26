import test from 'node:test';
import assert from 'node:assert/strict';
import { message, deferred, turn } from './plugin-harness.mjs';
import { setup, toolCalls, normal } from './task-fixtures.mjs';

const reply = text => message({ reply_format: 'guagua-v1', action: 'reply', mode: 'chat', messages: [text] });
const truncated = (reasoning = 509) => ({
    ...message('残缺内容绝不能沿用', 'length'),
    usage: { prompt_tokens: 805, completion_tokens: 512, completion_tokens_details: { reasoning_tokens: reasoning } }
});

test('短回复预算几乎全用于推理时只补答一次，不泄漏残文，不重复执行网页工具', async t => {
    let requests = 0;
    const h = setup(t, {
        http: { post() { requests++; return { data: { results: [{ title: '官方公告', summary: '周三发布', url: 'https://example.org/n' }] } }; } },
        response: (p, n, opt) => {
            if (n === 1) return toolCalls(['web_search', { query: '公告' }]);
            if (n === 2) return truncated();
            assert.equal(p.tools, undefined);
            assert.equal(opt.maxRetries, 0);
            assert.equal(p.thinking.type, 'disabled');
            assert.ok(p.max_tokens > 512);
            assert.match(JSON.stringify(p.messages), /周三发布/);
            assert.doesNotMatch(JSON.stringify(p.messages), /残缺内容/);
            return reply('查到了，周三发布。');
        }
    });
    await h.send('#呱瓜 查一下公告什么时候发', normal);
    assert.equal(h.calls.length, 3);
    assert.equal(requests, 1);
    assert.match(JSON.stringify(h.replies), /查到了/);
    assert.doesNotMatch(JSON.stringify([h.replies, h.api.memory.store.data]), /残缺内容/);
    assert.match(JSON.stringify(h.api.memory.store.history('12345:group:99999', 4)), /查到了/);
});

test('完整结束却损坏的 guagua-v1 消息重新生成，不做猜测式 JSON 修补', async t => {
    const h = setup(t, { response: (_, n) => n === 1 ?
        message('{"reply_format":"guagua-v1","action":"reply","mode":"chat","messages":["损坏消息"］') :
        reply('有效回复') });
    await h.send('#呱瓜 说句话');
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].tools, undefined);
    assert.doesNotMatch(JSON.stringify([h.calls[1], h.replies]), /损坏消息|AI对话请求发送失败/);
    assert.match(JSON.stringify(h.replies), /有效回复/);
});

test('普通截断与截断工具请求不自动加大开销，补答也不接受侧面工具调用', async t => {
    const results = [
        [truncated(0)],
        [truncated(495), truncated(509)],
        [truncated(), toolCalls(['web_search', { query: '无权限' }])],
        [{ ...truncated(), choices: [{ ...toolCalls(['web_search', { query: '无权限' }]).choices[0], finish_reason: 'length' }] }]
    ];
    for (const responses of results) {
        let network = 0;
        const h = setup(t, { response: (_, n) => responses[n - 1], http: { post() { network++; throw Error(); } } });
        await h.send('#呱瓜 短答');
        assert.equal(h.calls.length, responses.length);
        assert.equal(network, 0);
        assert.equal(h.api.memory.store.history('12345:group:99999', 5).length, 0);
        assert.doesNotMatch(JSON.stringify(h.replies), /残缺内容/);
    }
});

test('补答时重置会话，迟到结果不发不写', async t => {
    const gate = deferred();
    const h = setup(t, { response: (_, n) => n === 1 ? truncated() : gate.promise });
    const pending = h.send('#呱瓜 随便说两句');
    await turn();
    assert.equal(h.calls.length, 2);
    await h.send('#结束对话');
    gate.resolve(reply('不应该出现的补答'));
    await pending;
    assert.doesNotMatch(JSON.stringify([h.replies, h.api.memory.store.data]), /不应该出现的补答/);
});

test('短稿只交付完整正文，去掉自报字数，超长只重写一次且不把残稿发出去', async t => {
    const h = setup(t, { response: (_, n) => {
        if (n === 1) return message('【通知】周五开会，周一交稿。\n\n共 25 字（含标点），可直接发。');
        if (n === 3) return message('周五开会，周一交稿。');
        return message('超长正文'.repeat(12));
    } });
    const task = '整理 写成通知，30 字以内。周五开会，周一交稿。';
    for (let i = 0; i < 3; i++) { await h.cmd(task); await h.tick(); }
    assert.equal(h.calls[0].max_tokens, 512);
    assert.equal(h.tasks.get('T1').result, '【通知】周五开会，周一交稿。');
    assert.equal(h.tasks.get('T2').result, '周五开会，周一交稿。');
    assert.equal(h.tasks.get('T3').state, 'failed');
    assert.equal(h.calls.length, 5);
    assert.doesNotMatch(JSON.stringify(h.replies), /超长正文|共 25 字/);
});

test('短稿截断扩大一次预算且累计模型报告的实际 token，推理不重复相加', async t => {
    const h = setup(t, { response: (_, n) => n === 1 ? truncated(495) :
        { ...message('周三晚读书会。'), usage: { prompt_tokens: 302, completion_tokens: 11 } } });
    await h.cmd('整理 压缩到20字，周三晚读书会');
    await h.tick();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].max_tokens, 1200);
    assert.equal(h.calls[1].tools, undefined);
    assert.equal(h.tasks.get('T1').last.reasoning, 495);
    await h.cmd('状态 T1');
    assert.match(h.replies.at(-1), /1630 tokens（含推理 495）/);
});

test('十五个字的通知先超长、再被截断也不能触发第三次生成', async t => {
    const h = setup(t, { response: (_, n) => n === 1 ? message('不应交付的长通知'.repeat(3)) : truncated(495) });
    await h.cmd('整理 把开会通知压缩到十五个字');
    await h.tick();
    assert.equal(h.calls[0].max_tokens, 512);
    assert.equal(h.calls.length, 2);
    assert.equal(h.tasks.get('T1').state, 'failed');
    assert.doesNotMatch(JSON.stringify([h.replies, h.saved()]), /不应交付|残缺内容/);
});
