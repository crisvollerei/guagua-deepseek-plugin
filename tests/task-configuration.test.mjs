import test from 'node:test';
import assert from 'node:assert/strict';
import { message } from './plugin-harness.mjs';
import { setup, normal } from './task-fixtures.mjs';

const pluginConfig = {
    command: { chatPrefix: '#船[长]+', adminPrefix: '#管+', memoryCommand: '#记+', reset: '#收尾' },
    redisKeyPrefix: 'canoe',
    persona: { botName: '小舟' },
    deepseek: { defaultModel: 'custom-chat', models: { flash: 'custom-flash' } }
};

test('自定义前缀在任务、文件、群总结、待办的规则与帮助中一致，正则字符按字面处理', async t => {
    const h = setup(t, { pluginConfig });
    for (const name of ['任务', '文件', '群总结', '群待办', '待办']) {
        assert.equal(await h.send('#船[长]+' + name + ' 帮助'), 'taskCmd');
        assert.match(String(h.replies.at(-1)), /#船\[长\]\+/u);
    }
    for (const text of ['#呱瓜任务 帮助', '#船长任务 帮助', '#ds用量', '#memory 状态']) {
        assert.equal(await h.send(text), null);
    }
    await h.send('#船[长]+ 小舟支持定时提醒吗？');
    assert.match(String(h.replies.at(-1)), /小舟支持定时提醒/);
    assert.doesNotMatch(JSON.stringify(h.replies), /呱瓜|#ds|#memory/);
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.calls.length, 0);
});

test('自定义命令能预览、确认、投递和查结果，正文里提到的其他命令不改写', async t => {
    const h = setup(t, { pluginConfig });
    assert.equal(await h.send('#船[长]+ 30秒后提醒我喝水'), 'chat');
    assert.match(String(h.replies.at(-1)), /#船\[长\]\+任务 确认 T1/);
    assert.equal(h.tasks.get('T1').state, 'draft');
    assert.equal(await h.send('#船[长]+任务 确认 T1'), 'taskCmd');
    assert.match(String(h.replies.at(-1)), /#船\[长\]\+任务 状态 T1/);
    await h.tick(30001);
    await h.settle();
    assert.equal(h.tasks.get('T1').delivery, 'sent');
    await h.send('#船[长]+任务 结果 T1');
    assert.match(String(h.replies.at(-1)), /喝水/);
    assert.equal(h.calls.length, 0);

    const other = setup(t, { pluginConfig, response: () => message('请发送 #呱瓜任务 帮助 来查看原示例。') });
    await other.send('#船[长]+任务 整理 写一段说明');
    await other.tick();
    await other.settle();
    assert.equal(other.calls[0].model, 'custom-flash');
    assert.match(other.tasks.get('T1').result, /#呱瓜任务 帮助/);
});

test('独立记忆状态、分项用量和原话查询沿用管理前缀与各自权限', async t => {
    const h = setup(t, { pluginConfig, response: () => ({
        ...message('收到'), usage: { prompt_tokens: 22, completion_tokens: 11 }
    }) });
    const writes = new Set();
    let read;
    h.sandbox.redis.multi = () => ({
        hIncrBy(key) { writes.add(key); return this; },
        expire(key) { writes.add(key); return this; },
        async exec() {}
    });
    h.sandbox.redis.hGetAll = async key => { read = key; return {}; };
    await h.send('#船[长]+ 今天天气好');
    assert.equal(h.calls[0].model, 'custom-chat');
    assert.equal(await h.send('#记+ 状态'), 'memoryCmd');
    assert.match(String(h.replies.at(-1)), /#管\+用量/);
    assert.equal(await h.send('#管+用量', normal), 'denied');
    assert.equal(await h.send('#管+用量'), 'usageCmd');
    assert.match(read, /^canoe:usage:\d{4}-\d\d-\d\d$/u);
    assert.deepEqual([...writes], [read]);
    assert.equal(await h.send('#管+查记录', normal), 'lookupHistoryCmd');
    assert.match(String(h.replies.at(-1)), /#管\+查记录/);
    assert.ok(h.redisAccess.every(key => !String(key).startsWith('deepseekJS:')));
    assert.equal(h.calls.length, 1);
});

test('网页开关约束独立联网、强制调研和监控，保留普通聊天与离线整理', async t => {
    const h = setup(t, { pluginConfig: { ...pluginConfig, webSearch: { enabled: false } } });
    await h.send('#船[长]+ 联网 查新闻');
    await h.send('#船[长]+任务 调研 今年的开源新闻');
    await h.send('#船[长]+任务 监控 每30分钟 https://example.com/notice');
    assert.equal(h.tasks.jobs.length, 0);
    assert.equal(h.calls.length, 0);
    assert.match(JSON.stringify(h.replies), /联网.*关闭/);
    await h.send('#船[长]+ 普通问题');
    assert.ok(!h.calls[0].tools.some(x => /web_search|web_fetch/.test(x.function?.name)));
    await h.send('#船[长]+任务 整理 介绍一杯茶');
    await h.tick();
    await h.settle();
    assert.equal(h.tasks.get('T1').state, 'done');
    assert.equal(h.calls[1].model, 'custom-flash');
});

test('原生联网使用配置的辅助模型，普通对话的思考与采样设置不串入', async t => {
    const h = setup(t, { pluginConfig: { ...pluginConfig, deepseek: {
        ...pluginConfig.deepseek, thinking: { enabled: true, reasoningEffort: 'high' }
    } } });
    await h.send('#船[长]+ 讲讲周末');
    assert.equal(h.calls[0].thinking.type, 'enabled');
    assert.equal(h.calls[0].reasoning_effort, 'high');
    await h.send('#船[长]+ 联网 阅读 https://example.com/article');
    assert.equal(h.calls[1].model, 'custom-flash');
    assert.equal(h.calls[1].thinking.type, 'disabled');
    assert.equal(h.calls[1].tools[0].type, 'deepseek_read_url');
    assert.equal(h.calls[1].messages[1].content, '阅读 https://example.com/article');
    assert.match(h.calls[1].messages[0].content, /小舟/);
});
