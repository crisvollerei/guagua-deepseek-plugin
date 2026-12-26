import { TaskStore } from '../guagua-task-store.mjs';
import { pluginHarness, turn } from './plugin-harness.mjs';
import { FakeClock } from './fake-clock.mjs';
import { TaskService } from '../guagua-tasks.mjs';

export const MIN = 60000, DAY = 86400000;
export const start = Date.parse('2026-12-26T02:00:00Z');
export const normal = { isMaster: false };
export const privateChat = { group: undefined, group_id: null };
export const toolCalls = (...tools) => ({
    choices: [{ finish_reason: 'tool_calls', message: {
        role: 'assistant', content: null, tool_calls: tools.map(([name, args], i) => ({
            id: 'call-' + i, type: 'function', function: { name, arguments: JSON.stringify(args) }
        }))
    } }]
});

export function setup(t, options = {}) {
    const clock = new FakeClock(start);
    const h = pluginHarness(t, { taskClock: clock, listeningClock: clock, ...options });
    const { memory, tasks, web } = h.api;
    memory.roster.now = web.now = clock.now;
    const out = [];
    const contact = (type, id) => ({
        sendMsg: async body => { out.push({ type, id: String(id), body }); return true; },
        getInfo: async () => ({ sex: 1 }),
        getChatHistory: async () => [],
        getMemberMap: async () => new Map([22222, 33333, 44444, 55555, 66666, 77777].map(uid => [uid, {}]))
    });
    const bot = { uin: 12345, pickGroup: id => contact('group', id), pickUser: id => contact('user', id),
        pickMember: (_gid, id) => contact('member', id) };
    const event = (raw, fields) => h.event(raw, { bot, ...fields });
    const send = (raw, fields) => h.dispatch(event(raw, fields));
    const cmd = (text, fields) => send('#呱瓜任务 ' + text, fields);
    const tick = (delta = 0, service = tasks) => { clock.time += delta; return service.tick(); };
    const settle = async (service = tasks) => { await turn(); await Promise.all([...service.work.values()].map(w => w.promise)); };
    const saved = () => new TaskStore(h.root, tasks.logger).data;
    const restart = (opts = {}, old = tasks) => {
        old.dispose();
        const next = new TaskService({ directory: h.root, memory, muted: tasks.muted, webEnabled: tasks.webEnabled,
            chatPrefix: tasks.chatPrefix, botName: tasks.botName, model: tasks.model,
            complete: tasks.complete, web, logger: tasks.logger, now: clock.now, setTimer: clock.setTimer,
            clearTimer: clock.clearTimer, lookupBot: tasks.lookupBot, ...opts });
        t.after(() => next.dispose());
        next.start();
        return next;
    };
    return { ...h, tasks, clock, out, bot, event, send, cmd, tick, settle, saved, restart };
}

export function official(gateway = {}, bound = true) {
    const self = 'qqbot_101010', userId = self + '_member_abc', groupId = self + '_group_def';
    return {
        bot: { ...gateway, uin: self, adapter: { id: 'QQBot-Agent' },
            mappedUser: raw => bound && raw === userId ? 33333 : raw, mappedGroup: raw => bound && raw === groupId ? 99999 : raw },
        self_id: self, qqbot: { userId, groupId },
        user_id: bound ? 33333 : userId, group_id: bound ? 99999 : groupId
    };
}
