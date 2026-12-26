import test from 'node:test';
import assert from 'node:assert/strict';
import { message, pluginHarness } from './plugin-harness.mjs';

test('普通聊天不预读群历史，日常与明确详细请求使用不同输出预算', async t => {
    const h = pluginHarness(t, { config: { 'deepseekJS:historyLength': '' } });
    const everyday = h.event('#呱瓜 晚上好');
    let reads = 0;
    everyday.bot.pickGroup = () => ({ getChatHistory: async () => { reads++; return []; } });
    await h.dispatch(everyday);
    await h.dispatch(h.event('#呱瓜 详细解释一下磁铁为什么能吸铁'));
    assert.equal(reads, 0);
    assert.equal(h.calls[0].thinking.type, 'disabled');
    assert.equal(h.calls[0].max_tokens, 512);
    assert.match(h.calls[0].messages[0].content, /日常接话默认用一两句/);
    assert.equal(h.calls[1].max_tokens, 2400);
    h.redis.set('deepseekJS:thinking_enabled', 'true');
    await h.dispatch(h.event('#呱瓜 今天真开心呀'));
    assert.equal(h.calls[2].reasoning_effort, 'low');
    assert.equal(h.calls[2].max_tokens, 1600);
});

test('显式原生联网调用 Flash，区分搜索及读链接并仅输出可信来源字段', async t => {
    const h = pluginHarness(t, { config: { 'deepseekJS:model_type': 'deepseek-v4-pro', 'deepseekJS:thinking_enabled': 'true' },
        response: () => ({ choices: [{ finish_reason: 'stop', message: { content: '官方页面给出了简短说明。',
            server_tool_calls: [{ calls: [{ status: 'completed', signature: 'PRIVATE_WIRE_DATA' }] }],
            annotations: [
                { type: 'url_citation', url_citation: { url: 'https://example.com/source' } },
                { type: 'url_citation', url_citation: { url: 'file:///etc/config' } }
            ] } }] }) });
    await h.dispatch(h.event('#呱瓜 联网 查一下最新消息'));
    await h.dispatch(h.event('#呱瓜 联网 阅读 https://example.com/source'));
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].model, 'deepseek-flash');
    assert.deepEqual([...h.calls[0].tools.map(tool => tool.type)], ['deepseek_web_search']);
    assert.deepEqual([...h.calls[1].tools.map(tool => tool.type)], ['deepseek_read_url']);
    assert.equal(h.calls[0].thinking.type, 'disabled');
    assert.equal(h.calls[0].messages.length, 2);
    assert.equal(h.calls[0].messages[1].content, '查一下最新消息');
    assert.match(JSON.stringify(h.replies), /https:\/\/example\.com\/source/);
    assert.doesNotMatch(JSON.stringify(h.replies), /PRIVATE_WIRE_DATA|file:\/\//);
});

test('摘要凑批或超时再执行，失败退避的会话不会挡住下一个', async t => {
    const h = pluginHarness(t);
    const { memory } = h.api;
    let now = Date.now();
    const summarized = [];
    memory.now = memory.store.now = () => now;
    memory.complete = async (params, task) => {
        assert.equal(task, 'summary');
        const input = JSON.parse(params.messages[1].content);
        summarized.push(input.messages.length);
        if (input.messages[0].content === '故障会话') throw Error('temporary failure');
        return message('摘要');
    };
    memory.store.queueSummary('first', [{ role: 'user', content: '故障会话' }]);
    await memory.tick();
    assert.deepEqual(summarized, []);
    now += 600000;
    await memory.tick();
    assert.deepEqual(summarized, [1]);
    memory.store.queueSummary('second', Array.from({ length: 8 }, () => ({ role: 'user', content: '另一个会话' })));
    await memory.tick();
    assert.deepEqual(summarized, [1, 8]);
    assert.equal(memory.store.data.sessions.first.pendingSummary.length, 1);
    assert.equal(memory.store.data.sessions.second.pendingSummary.length, 0);
});

test('查询历史优先用本群可读的记录，排除其他群、其他账号和命令行', async t => {
    const h = pluginHarness(t);
    const e = h.event('#ds查记录 豆包');
    const rows = [
        { message_id: e.message_id, group_id: e.group_id, user_id: 33333, raw_message: '豆包 当前命令' },
        { group_id: 88888, user_id: 33333, raw_message: '豆包 外群原话' },
        { self_id: 88888, group_id: e.group_id, user_id: 33333, raw_message: '豆包 另一个机器人' },
        { group_id: e.group_id, user_id: 33333, raw_message: '#其他插件 豆包' },
        { group_id: e.group_id, user_id: 33333, message: [
            { type: 'text', data: { text: '豆包今天睡了一下午' } }, { type: 'image', data: { url: 'https://example.com/not-public' } }
        ] }
    ];
    e.bot.pickGroup = groupId => ({ getChatHistory: async (_start, count) => {
        assert.equal(groupId, e.group_id);
        assert.equal(count, 60);
        return { data: { messages: rows } };
    } });
    await h.dispatch(e);
    assert.equal(h.calls.length, 0);
    assert.match(JSON.stringify(h.replies), /豆包今天睡了一下午/);
    assert.doesNotMatch(JSON.stringify(h.replies), /当前命令|外群原话|另一个机器人|其他插件|not-public/);
});

test('模型需要前文时才获得历史工具，私聊历史回退到当前用户会话', async t => {
    const h = pluginHarness(t, { response: (params, round) => {
        if (round === 1) {
            assert.ok(params.tools.some(tool => tool.function?.name === 'chat_history_lookup'));
            return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
                { id: 'history-1', type: 'function', function: { name: 'chat_history_lookup', arguments: '{"keyword":"豆包","group_id":"88888"}' } }
            ] } }] };
        }
        const result = JSON.parse(params.messages.at(-1).content);
        assert.ok(result.matches.some(hit => hit.text === '豆包怕水'));
        assert.doesNotMatch(JSON.stringify(result), /别人的私聊/);
        return message('刚才说它怕水。');
    } });
    const conversation = '12345:private:33333';
    const saved = content => [{ role: 'user', content: `userid:33333\n发言内容:<user_msg>${content}</user_msg>` }];
    h.api.memory.store.appendHistory(conversation, saved('豆包怕水'), 3);
    h.api.memory.store.appendHistory('12345:private:88888', saved('豆包 别人的私聊'), 3);
    await h.dispatch(h.event('#呱瓜 之前说豆包什么来着？', { group_id: null, group: undefined }));
    assert.equal(h.calls.length, 2);
    assert.match(JSON.stringify(h.replies), /刚才说它怕水/);
});

test('按调用类型累计 API 输出及思考 token，主人的查询不产生模型调用', async t => {
    const hashes = new Map();
    const h = pluginHarness(t, { response: () => ({ ...message('好的呀'), usage: {
        prompt_tokens: 120, prompt_cache_hit_tokens: 80, completion_tokens: 60, completion_tokens_details: { reasoning_tokens: 42 }
    } }) });
    h.sandbox.redis.multi = () => {
        const tx = {
            hIncrBy(key, field, value) {
                if (!hashes.has(key)) hashes.set(key, {});
                const hash = hashes.get(key);
                hash[field] = (hash[field] || 0) + value;
                return tx;
            },
            expire: () => tx, exec: async () => []
        };
        return tx;
    };
    h.sandbox.redis.hGetAll = async key => hashes.get(key) || {};
    await h.dispatch(h.event('#呱瓜 晚上好'));
    await h.dispatch(h.event('#ds用量'));
    assert.match(JSON.stringify(h.replies), /聊天回答轮 1 次 · 输入 120（命中 80） · 输出 60 · 其中思考 42/);
    assert.equal(h.calls.length, 1);
    assert.equal(await h.dispatch(h.event('#ds用量', { isMaster: false })), 'denied');
});

test('回顾某个旧话题可查原话，本轮问题本身不作为旧证据', async t => {
    let lookup;
    const h = pluginHarness(t, { response: (params, round) => {
        if (round === 1) {
            assert.ok(params.tools.some(tool => tool.function?.name === 'chat_history_lookup'));
            return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [
                { id: 'history', type: 'function', function: { name: 'chat_history_lookup', arguments: '{"keyword":"车票"}' } }
            ] } }] };
        }
        lookup = JSON.parse(params.messages.at(-1).content);
        return message('提过车票。');
    } });
    const privateChat = { group_id: null, group: undefined };
    const event = h.event('#呱瓜 那张车票还记得吗？', privateChat);
    h.api.memory.observeMany([{ event: h.event('我订了车票', privateChat), content: '我订了车票' }], { defer: true });
    await h.dispatch(event);
    assert.deepEqual(lookup.matches.map(row => row.text), ['我订了车票']);
    assert.ok(Number.isFinite(lookup.matches[0].at));
});
