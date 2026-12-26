import * as fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deferred, message } from './plugin-harness.mjs';

test('独立目录从 index.js 真正加载整套 ESM，入口重载取消旧执行器并接续队列', { timeout: 8000 }, async t => {
    const base = fileURLToPath(new URL('./.tmp/', import.meta.url));
    fs.mkdirSync(base, { recursive: true });
    const root = fs.mkdtempSync(path.join(base, 'guagua-entry-'));
    const output = [], calls = [], log = [];
    const started = deferred(), oldResponse = deferred(), delivered = deferred();
    // 调度器的定时器会 unref。模拟宿主的存活句柄，避免单测在回执前自行退出。
    const host = setInterval(() => {}, 1000);
    t.after(() => clearInterval(host));
    const fakeBot = { uin: 12345, pickUser: uid => ({ sendMsg: async text => {
        output.push({ uid, text });
        delivered.resolve();
        return { message_id: 'new' };
    } }) };
    const mock = {
        plugin: class { constructor(options) { this.options = options; } },
        logger: { info: text => log.push(text), warn() {}, error: text => log.push(text) },
        Bot: { 12345: fakeBot },
        redis: { get: async () => undefined, keys: async () => [] },
        __guaguaMemoryService: undefined,
        taskStub: async (params, options) => {
            calls.push({ params, options });
            if (calls.length === 1) { started.resolve(); return oldResponse.promise; }
            return message('新实例完成');
        }
    };
    const previous = Object.fromEntries(Object.keys(mock).map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
    Object.assign(globalThis, mock);
    t.after(() => {
        globalThis.__guaguaMemoryService?.dispose();
        for (const [k, descriptor] of Object.entries(previous)) {
            if (descriptor) Object.defineProperty(globalThis, k, descriptor);
            else delete globalThis[k];
        }
        assert.equal(path.dirname(root), path.resolve(base));
        assert.ok(path.basename(root).startsWith('guagua-entry-'));
        fs.rmSync(root, { force: true, recursive: true });
    });
    for (const name of ['index.js', 'config.js', 'package.json', 'guagua-memory.mjs', 'guagua-roster.mjs', 'guagua-vision.mjs',
        'guagua-web.mjs', 'guagua-reply.mjs', 'guagua-listen.mjs', 'guagua-model.mjs',
        'guagua-task-agent.mjs', 'guagua-task-plan.mjs', 'guagua-task-store.mjs', 'guagua-tasks.mjs',
        'guagua-materials.mjs', 'guagua-documents.mjs']) {
        fs.copyFileSync(new URL('../' + name, import.meta.url), path.join(root, name));
    }
    for (const [name, code] of Object.entries({
        axios: 'export default {post(){throw Error("no network")},get(){throw Error("no network")}}',
        openai: 'export default class { constructor() { this.apiKey="test"; this.chat={completions:{create:globalThis.taskStub}} } }'
    })) {
        const pkg = path.join(root, 'node_modules', name);
        fs.mkdirSync(pkg, { recursive: true });
        fs.writeFileSync(path.join(pkg, 'package.json'), '{"type":"module","main":"index.js"}');
        fs.writeFileSync(path.join(pkg, 'index.js'), code);
    }
    const entry = await import(pathToFileURL(path.join(root, 'index.js')).href);
    assert.deepEqual(Object.keys(entry).sort(), ['DeepSeek', 'GuaguaGroupNotice']);
    const instance = new entry.DeepSeek();
    const original = globalThis.__guaguaMemoryService;
    const raw = '#呱瓜任务 整理 发言稿';
    const event = { self_id: 12345, user_id: 33333, bot: fakeBot, msg: raw, message_id: 'one',
        message: [{ type: 'text', text: raw }], reply: async text => { output.push({ text }); return true; } };
    await instance.accept(event);
    const command = instance.options.rule.find(rule => new RegExp(rule.reg).test(raw));
    assert.equal(command.fnc, 'taskCmd');
    await instance.taskCmd(event);
    await started.promise;
    const next = await import(pathToFileURL(path.join(root, 'index.js')).href + '?reload=1');
    assert.equal(typeof next.DeepSeek, 'function');
    assert.equal(original.active, false);
    assert.equal(calls[0].options.signal.aborted, true);
    oldResponse.resolve(message('旧实例不能发'));
    await delivered.promise;
    assert.equal(calls.length, 2);
    assert.equal(output.length, 2);
    assert.equal(String(output[1].uid), '33333');
    assert.match(output[1].text, /新实例完成/);
    assert.equal(log.filter(s => s.includes('[呱瓜任务] 已加载 tasks-4')).length, 2);
});
