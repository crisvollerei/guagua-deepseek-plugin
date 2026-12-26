import { createHash } from 'node:crypto';
import { completionMessage } from './guagua-model.mjs';
import { AGENT_REVISION, executeTask, taskText } from './guagua-task-agent.mjs?rev=tasks-4';
import { TaskStore, status, validActor } from './guagua-task-store.mjs?rev=tasks-4';
import { MaterialPool, checkLabels, checkMaterialQuestion, expiredMaterial } from './guagua-materials.mjs?rev=tasks-4';
import { TASK_HELP, TaskError, checkInput, kinds, materialNames, materialRequest, nextOccurrence, offlineOnly, parsePlan, proposalPlan, taskTime,
    checkDestination, intentRequest, localIntent, proposalHelp, resolveIntent, taskCandidate, transientTaskText } from './guagua-task-plan.mjs?rev=tasks-4';
export { taskPattern, commandBody, taskProposalTool } from './guagua-task-plan.mjs?rev=tasks-4';

if (TaskStore.revision !== 'tasks-4' || AGENT_REVISION !== 'tasks-4') {
    throw new Error('[呱瓜任务] 任务存储或执行模块版本不一致，请配套更新后重启。');
}

const SECOND = 1000, MINUTE = 60000, DAY = 86400000;
const ACTIVE_MS = 4 * MINUTE;
const final = new Set(['done', 'cancelled', 'failed']);
const id = value => value == null ? '' : String(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);
const failed = result => result === false || result == null || result?.error || result?.status === 'failed' ||
    result?.ok === false || result?.success === false || Number(result?.retcode) !== 0 && result?.retcode != null;
const pageSize = 1000;
const kindName = spec => materialNames[spec.material?.type] || kinds[spec.kind];
const clip = (s, n) => Array.from(s || '').slice(0, n).join('');
const scope = a => a.bot + (a.group ? ':group:' + a.group : ':private:' + a.uid);
const owns = (a, b) => a.uid === b.uid && a.bot === b.bot && a.group === b.group &&
    a.rawUser === b.rawUser && a.rawGroup === b.rawGroup;
const ageText = ms => ms < MINUTE ? Math.max(0, Math.ceil(ms / SECOND)) + ' 秒' : Math.ceil(ms / MINUTE) + ' 分钟';
const ownerKey = a => digest(a.uid);
function actor(e) {
    const a = { bot: id(e.self_id || e.bot?.uin || e.bot?.self_id), uid: id(e.user_id), group: id(e.group_id),
        rawUser: id(e.qqbot?.userId), rawGroup: id(e.qqbot?.groupId), master: e.isMaster === true };
    if (!validActor(a) || a.bot === a.uid || (e.post_type && e.post_type !== 'message')) throw new TaskError('无法确认本次任务的发送者和原会话。');
    return a;
}
function fingerprint(e, a) {
    const mid = id(e.message_id ?? e.messageId);
    return mid ? digest([scope(a), a.uid, a.rawGroup, a.rawUser, mid]) : '';
}
function readIntent(result) {
    const reply = completionMessage(result, { allowTools: true, label: '任务识别' });
    const calls = reply.tool_calls;
    if (calls?.length && (calls.length !== 1 || calls[0].function.name !== 'propose_task')) return null;
    try {
        const raw = calls?.length ? calls[0].function.arguments : reply.content.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/giu, '');
        const data = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data) ||
            Object.entries(data).some(([k, v]) => !['kind', 'when', 'subject', 'condition', 'keyword'].includes(k) || typeof v !== 'string')) return null;
        return data;
    } catch { return null; }
}
function pages(text) {
    const result = [];
    let rest = taskText(text);
    while (rest) {
        let part = clip(rest, pageSize);
        if (part.length < rest.length) {
            const i = Math.max(part.lastIndexOf('\n'), part.lastIndexOf('。'), part.lastIndexOf('！'), part.lastIndexOf(' '));
            if (i > pageSize / 2) part = part.slice(0, i + 1);
        }
        result.push(part.trim());
        rest = rest.slice(part.length).trimStart();
    }
    return result;
}
function resultPage(job, page, prefix) {
    const parts = pages(job.result || '');
    if (!parts.length) return detail(job, Date.now(), prefix);
    if (!Number.isSafeInteger(page) || page < 1 || page > parts.length) return `共 ${parts.length} 页，请指定有效页码。`;
    const next = page < parts.length ? `\n下一页用 ${prefix}任务 结果 ${job.id} ${page + 1}` : '';
    return `${job.id} · ${kindName(job.spec)}${parts.length > 1 ? ` · ${page}/${parts.length}` : ''}\n${parts[page - 1]}${next}`;
}
function detail(job, now, prefix) {
    const run = job.run || job.last;
    const lines = [`${job.id} · ${kindName(job.spec)} · ${status[job.state]}`, clip(taskText(job.spec.text), 180)];
    if (job.state === 'draft') {
        const mode = { auto: '按需联网', research: '联网调研', write: '只交给模型整理，不联网搜索', watch: '定期读取网页', reminder: '到点原样提醒，不调用模型' };
        const source = job.spec.material;
        const summary = !source ? mode[job.spec.kind] : (source.type === 'file' ? '读取指定的 1 份附件' :
            `读取本群最近最多 ${source.count} 条可用文字`) + '，将所需文字交给模型整理，不搜索网页。' + (job.owner.group ? '结果在本群可见。' : '');
        lines.push(summary + (job.spec.text.length > 180 ? '，仅预览前 180 字' : ''));
        lines.push(`确认后才执行，10 分钟内发 ${prefix}任务 确认 ${job.id}`);
    }
    if (job.spec.label && ['waiting', 'draft', 'paused'].includes(job.state)) {
        const at = job.spec.kind === 'watch' && !job.runs ? job.spec.firstCheck : job.due;
        lines.push(`${job.spec.label} · ${taskTime(at)}（北京时间）`);
    } else if (job.state === 'waiting' && job.due > now) lines.push(`最早 ${taskTime(job.due)}（北京时间）继续`);
    if (job.state === 'running') lines.push(`${job.stage}，已用时 ${ageText(now - run.started)}`);
    if (run) lines.push(`模型 ${run.calls} 次，搜索 ${run.searches} 次，读网页 ${run.fetches} 次` +
        (run.indexReads ? `（其中 ${run.indexReads} 次复用搜索正文）` : '') +
        (run.input || run.output ? `，已报告 ${run.input + run.output} tokens` : '') +
        (run.reasoning ? `（含推理 ${run.reasoning}）` : ''));
    const webNotes = [run?.webFailures && `网页操作失败 ${run.webFailures} 次`, run?.retries && `重试 ${run.retries} 次`,
        run?.switched && '已尝试备用来源', run?.noProgress && '没有新增资料，已停止检索'].filter(Boolean);
    if (webNotes.length) lines.push(webNotes.join('，'));
    if (job.note) lines.push(job.note);
    if (job.waitingForRoster) lines.push('暂时无法核实群成员，等待名单恢复后自动继续。');
    if (job.question) lines.push(job.question, `请发 ${prefix}任务 补充 ${job.id} 内容`);
    if (job.delivery === 'unsent') lines.push('未能确认送达，未改投其他会话。');
    if (job.result) lines.push(`最近结果 ${taskTime(job.resultAt)}，查看用 ${prefix}任务 结果 ${job.id}`);
    return lines.join('\n');
}
function clock(now) {
    return { started: now, deadline: now + ACTIVE_MS, calls: 0, tools: 0, searches: 0, fetches: 0,
        input: 0, output: 0, material: [], sources: [], seen: [] };
}
function stopRun(job) {
    if (!job.run) return;
    const { calls, searches, fetches, input, output } = job.run;
    job.last = { calls, searches, fetches, input, output };
    for (const name of ['reasoning', 'indexReads', 'webFailures', 'retries', 'switched', 'noProgress']) {
        if (job.run[name]) job.last[name] = job.run[name];
    }
    delete job.run;
    delete job.stage;
}
function waitBounded(value, ms, timers, signal) {
    let timer, cancel;
    const stopped = new Promise((_, reject) => {
        cancel = () => reject(new TaskError('任务已停止。', 'CANCELLED'));
        if (signal?.aborted) return cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        timer = timers.setTimer(() => reject(new TaskError('任务执行超时，可手动重试。', 'TIMEOUT')), Math.max(1, ms));
        timer.unref?.();
    });
    return Promise.race([value, stopped]).finally(() => {
        timers.clearTimer(timer);
        signal?.removeEventListener('abort', cancel);
    });
}

export class TaskService {
    static revision = 'tasks-4';
    constructor({ directory, memory, muted, complete, web, webEnabled, lookupBot, logger = console,
        chatPrefix = '#呱瓜', botName = '呱瓜', model = 'deepseek-flash',
        now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
        Object.assign(this, { chatPrefix, botName, model, memory, muted, complete, web, webEnabled, lookupBot, logger, now, setTimer, clearTimer });
        this.store = new TaskStore(directory, logger);
        this.materials = new MaterialPool(now, chatPrefix, botName);
        this.active = true;
        this.work = new Map();
        this.intents = new Map();
        this.live = new Map();
        this.delay = new Map();
        this.lastCleanup = -Infinity;
    }
    get jobs() { return this.store.data.jobs; }
    get(key) { return this.jobs.find(j => j.id === key); }
    update(key, fn) {
        if (!this.active) throw new TaskError('插件已卸载。', 'CANCELLED');
        const job = structuredClone(this.get(key));
        if (!job) throw new TaskError('任务不存在。');
        const changes = {};
        job.updated = this.now();
        fn(job, changes);
        this.store.commit(job, changes);
    }
    start() {
        if (!this.active || this.store.blocked) return;
        try {
            // 已向适配器提交但进程未收到回执，不能假设发送失败而自动重发。
            if (this.jobs.some(j => j.delivery === 'sending' || j.state === 'accepting')) {
                this.store.change(data => {
                    for (const job of data.jobs) {
                        if (job.delivery === 'sending') {
                            job.delivery = 'unsent';
                            if (job.state === 'waiting' && job.spec.every) {
                                job.state = 'paused';
                                job.note = '重启前发送回执未确认，已暂停后续执行。';
                            }
                        }
                        if (job.state === 'accepting') {
                            job.state = 'paused';
                            job.note = '启动回执未确认，请手动继续。';
                        }
                    }
                });
            }
            this.cleanup();
            this.schedule();
        } catch { this.logger.error?.('[呱瓜任务] 启动检查未完成，保留原文件。'); }
    }
    dispose() {
        this.active = false;
        this.clearTimer(this.timer);
        for (const { controller } of this.work.values()) controller.abort();
        for (const { controller } of this.intents.values()) controller.abort();
        this.intents.clear();
        this.materials.clear();
        this.live.clear();
        this.delay.clear();
    }
    cleanup() {
        this.materials.sweep();
        const now = this.now();
        const sweep = now >= this.lastCleanup + 60 * MINUTE;
        // 重启和重置后，不能让已经无法确认的预览继续占用普通用户的草稿名额。
        const lost = j => j.spec.material && (j.state === 'draft' || j.state === 'input') && !this.materials.sources.has(j.id);
        const missing = this.jobs.some(lost);
        const expired = j => (j.state === 'draft' ? now - j.created >= 10 * MINUTE :
            (final.has(j.state) || j.state === 'input') && now - j.updated >= 7 * DAY);
        if (!missing && !sweep && !this.jobs.some(j => j.state === 'draft' && expired(j))) return;
        if (!missing && !this.jobs.some(expired) && !Object.values(this.store.data.receipts).some(value => now - value.at >= DAY) &&
            !Object.values(this.store.data.rates).some(value => now - Math.max(value.accepted || 0, value.started || 0) >= DAY)) {
            this.lastCleanup = now;
            return;
        }
        this.store.change(data => {
            data.jobs = data.jobs.filter(job => !expired(job));
            if (missing) for (const job of data.jobs) {
                if (!lost(job)) continue;
                job.state = 'cancelled';
                job.updated = now;
                job.note = expiredMaterial;
                delete job.question;
                delete job.context;
                delete job.delivery;
            }
            for (const [key, value] of Object.entries(data.receipts)) if (now - value.at >= DAY) delete data.receipts[key];
            for (const [key, value] of Object.entries(data.rates)) if (now - Math.max(value.accepted || 0, value.started || 0) >= DAY) delete data.rates[key];
        });
        this.lastCleanup = now;
        for (const key of this.delay.keys()) if (!this.get(key)) this.delay.delete(key);
        for (const key of this.materials.sources.keys()) if (!this.get(key)) this.materials.sources.delete(key);
    }
    cool(a) {
        if (a.master) return 0;
        const rate = this.store.data.rates[ownerKey(a)];
        return rate ? Math.max(rate.accepted ?? -Infinity, rate.started ?? -Infinity) + MINUTE - this.now() : 0;
    }
    busy(a, except) {
        if (a.master) return false;
        return this.jobs.some(j => j.id !== except && j.owner.uid === a.uid && !j.owner.master &&
            (this.work.has(j.id) || ['running', 'accepting'].includes(j.state) ||
                j.state === 'waiting' && Math.max(j.due, this.delay.get(j.id) || 0) <= this.now()));
    }
    checkLimit(a, except) {
        if (this.busy(a, except)) throw new TaskError('你有任务正在执行，请等它结束或先取消。');
        const delay = this.cool(a);
        if (delay > 0) throw new TaskError(`每人一分钟可发起一次任务，还需等 ${Math.ceil(delay / SECOND)} 秒。`);
    }
    markRate(changes, a, field, at) {
        const who = ownerKey(a);
        changes.rate = { [who]: { ...this.store.data.rates[who], [field]: at } };
    }
    mark(changes, a, key, mid, paid) {
        if (paid && !a.master) this.markRate(changes, a, 'accepted', this.now());
        if (mid) changes.receipt = { [mid]: { key, at: this.now() } };
    }
    checkSpec(spec) {
        if (!this.webEnabled && ['watch', 'research'].includes(spec.kind)) throw new TaskError('联网已关闭，未创建任务。');
    }
    async respond(e, text) {
        try {
            if (!this.active || this.muted(scope(actor(e)))) return false;
            return !failed(await waitBounded(e.reply(taskText(text)), 10000, this));
        }
        catch { return false; }
    }

    // 只替换内置帮助文字，用户材料、任务内容和结果不做命令替换。
    hint(text) {
        return text.replace(/#呱瓜|呱瓜/gu, token => token === '#呱瓜' ? this.chatPrefix : this.botName);
    }
    candidate(raw) { return taskCandidate(raw, this.botName) || Boolean(materialRequest(raw, true, false, this.botName)); }
    // 仅缓存原始接入身份下的短期定位信息，不在接收文件或群上传通知时下载。
    noteFile(e, upload = false) {
        const message = upload ? [{ type: 'file', data: e.file }] : e.message;
        if (!Array.isArray(message) || !message.some(p => p?.type === 'file')) return false;
        if (!this.active || this.store.blocked) return true;
        try {
            const a = actor(upload ? { self_id: e.self_id, bot: e.bot, user_id: e.user_id, group_id: e.group_id, qqbot: e.qqbot } : e);
            if (this.muted(scope(a))) return true;
            this.materials.remember(a, message);
        } catch { /* 无法确认上传者时不提供最近文件入口。 */ }
        return true;
    }
    material(e, raw, history, natural = false, fileQuote) {
        const attached = [e.message, e.qqbot && e.source?.message].some(items => Array.isArray(items) && items.some(p => p?.type === 'file'));
        const request = materialRequest(raw, natural, attached, this.botName);
        if (!request) return false;
        if (fileQuote) request.fileQuote = fileQuote;
        return this.handle(e, '', { request, history });
    }
    transient(raw) { return transientTaskText(raw, this.botName); }
    // 只有确定不是任务时才让聊天继续。分类器没有网页、历史、成员或发消息的权限。
    async propose(e, raw) {
        let pending, key;
        try {
            const a = actor(e);
            if (!this.active || this.muted(scope(a))) return true;
            if (this.store.blocked) throw new TaskError('任务文件异常，已暂停处理，请主人检查数据和备份。');
            this.memory.registerBot(e.bot);
            this.memory.roster.noteMessage(e);
            if (!this.routeValid(a)) throw new TaskError('无法核验本次接入身份，请重新确认绑定。');
            this.cleanup();
            const mid = fingerprint(e, a);
            if (mid && (this.intents.has(mid) || this.now() - this.store.data.receipts[mid]?.at < DAY)) return true;
            const now = this.now();
            let suggestion = localIntent(raw, now, a.master, a.group, this.botName);
            if (!suggestion) {
                if (!a.master) {
                    if ([...this.intents.values()].some(entry => entry.owner.uid === a.uid)) throw new TaskError('上一条委托还在识别，请稍后再试。');
                    if (this.jobs.some(j => j.owner.uid === a.uid && j.state === 'draft')) throw new TaskError('你有一份待确认任务，请先确认或取消。');
                    this.checkLimit(a);
                }
                const token = this.memory.token(e);
                const controller = new AbortController();
                pending = { owner: a, controller };
                key = mid || Symbol();
                this.intents.set(key, pending);
                const valid = () => !controller.signal.aborted && this.active && !this.muted(scope(a)) &&
                    this.memory.current(token) && this.routeValid(a) && owns(a, actor(e));
                try {
                    const result = await waitBounded(this.complete(intentRequest(raw, this.model), 'intent', controller.signal), 15000, this, controller.signal);
                    if (!valid()) return true;
                    suggestion = resolveIntent(raw, readIntent(result), now, a.master);
                } catch (error) {
                    if (!valid()) return true;
                    const code = /^(?:MODEL_[A-Z_]+|TIMEOUT)$/u.test(error?.code) ? error.code : 'REQUEST';
                    this.logger.warn?.(`[呱瓜任务] 意图识别未完成，未创建任务（${code}）`);
                    suggestion = { message: proposalHelp };
                }
            }
            if (!suggestion) return false;
            if (!suggestion.spec) await this.respond(e, this.hint(suggestion.message));
            else await this.handle(e, '', { proposal: suggestion.spec });
        } catch (error) {
            await this.respond(e, error instanceof TaskError ? error.message : this.hint(proposalHelp));
        } finally {
            if (pending) {
                pending.controller.abort();
                this.intents.delete(key);
            }
        }
        return true;
    }
    async offer(e, raw, args) {
        const spec = proposalPlan(raw, args, this.now(), e.isMaster === true);
        if (!spec) return false;
        await this.handle(e, '', { proposal: spec });
        return true;
    }
    async handle(e, input, { proposal, reference, request, history } = {}) {
        if (!this.active) return;
        try {
            const a = actor(e);
            if (this.muted(scope(a))) return;
            if (this.store.blocked) throw new TaskError('任务文件异常，已暂停处理，请主人检查数据和备份。');
            this.memory.registerBot(e.bot);
            this.memory.roster.noteMessage(e);
            if (!this.routeValid(a)) throw new TaskError('无法核验本次接入身份，请重新确认绑定。');
            this.cleanup();
            const mid = fingerprint(e, a);
            const seen = mid && this.store.data.receipts[mid];
            if (seen && this.now() - seen.at < DAY) return;
            if (request) {
                if (request.help) return this.respond(e, this.hint(request.help));
                const entry = this.materials.reserve(a, e, request, history);
                const spec = { kind: 'write', text: request.text, material: request.source, at: this.now(), every: 0, label: '' };
                return await this.create(e, a, spec, mid, request.natural, entry);
            }
            if (proposal) return await this.create(e, a, proposal, mid, true);
            if (input === '' || /^(?:帮助|help)$/iu.test(input)) return this.respond(e, this.hint(TASK_HELP));
            if (/^管理(?:\s|$)/u.test(input)) return await this.manage(e, a, mid, input);
            if (input === '列表' || input === '我的任务') return this.list(e, a, 1);
            const page = /^列表\s+(\d+)$/u.exec(input);
            if (page) return this.list(e, a, Number(page[1]));
            const cmd = /^(状态|进度|查看|结果|取消|停止|删除|暂停|继续|恢复|重试|确认|补充|追问)(?=\s|[Tt]\d|$)\s*(?:[Tt]?(\d+))?(?:\s+([\s\S]+))?$/u.exec(input);
            if (cmd || /^T\d+$/iu.test(input)) {
                const op = cmd?.[1] || '状态', num = cmd ? cmd[2] : input.slice(1);
                if (!num && ['状态', '进度', '查看'].includes(op)) return this.list(e, a, 1);
                if (!num) throw new TaskError(`请指定任务编号，例如 ${this.chatPrefix}任务 ${op} T1`);
                return await this.control(e, a, mid, op, 'T' + Number(num), cmd?.[3]?.trim() || '');
            }
            if (/^(?:列表|状态|进度|查看|结果|取消|停止|删除|暂停|继续|恢复|重试|确认|补充|追问)(?:\s|[Tt#])/u.test(input)) {
                throw new TaskError(`指令格式不对，请用 ${this.chatPrefix}任务 帮助 查看用法。`);
            }
            const spec = parsePlan(input.replace(/^(?:新建|创建)\s+/u, ''), this.now(), a.master);
            if (reference) {
                if (spec.kind !== 'write') throw new TaskError('引用内容仅可用于不联网的整理任务。');
                checkInput('write', reference);
                spec.reference = clip(reference, 3000);
            }
            return await this.create(e, a, spec, mid, false);
        } catch (err) {
            if (!(err instanceof TaskError)) this.logger.error?.('[呱瓜任务] 指令处理异常，未向会话回传内部错误。');
            return this.respond(e, err instanceof TaskError ? err.message : '任务处理异常，请查列表确认状态。');
        }
    }
    // 机器人主人可以停止本群任务，但不能读取他人材料、代确认或重启。
    manage(e, a, mid, input) {
        if (!a.master || !a.group) throw new TaskError('只有机器人主人可以在当前群管理运行中的群任务。');
        const match = /^管理(?:\s+取消\s+[Tt]?(\d+)|\s+(\d+))?$/u.exec(input);
        if (!match) throw new TaskError(`请用 ${this.chatPrefix}任务 管理 或 ${this.chatPrefix}任务 管理 取消 T1。`);
        const active = this.jobs.filter(j => a.bot === j.owner.bot && a.group === j.owner.group &&
            a.rawGroup === j.owner.rawGroup && j.state !== 'draft' && (!final.has(j.state) || j.delivery === 'pending'));
        if (match[1]) {
            const job = active.find(j => j.id === 'T' + Number(match[1]));
            if (!job) throw new TaskError('本群没有该运行项。');
            return this.stop(e, a, mid, job, '取消');
        }
        if (!active.length) return this.respond(e, '本群没有运行项。');
        const count = Math.ceil(active.length / 10);
        const page = Number(match[2] || 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > count) throw new TaskError(`管理列表共 ${count} 页。`);
        const lines = active.slice((page - 1) * 10, page * 10).map(j =>
            `${j.id} ${kindName(j.spec)} · ${status[j.state]}${j.spec.every ? ' · 重复' : ''}`);
        return this.respond(e, [`本群运行项 ${page}/${count}`, ...lines, `停止指定任务用 ${this.chatPrefix}任务 管理 取消 T编号`].join('\n'));
    }
    list(e, a, page) {
        const jobs = this.jobs.filter(j => owns(a, j.owner)).reverse();
        if (!jobs.length) return this.respond(e, `本会话还没有你的任务。发 ${this.chatPrefix}任务 帮助 查看用法。`);
        const count = Math.ceil(jobs.length / 8);
        if (!Number.isInteger(page) || page < 1 || page > count) return this.respond(e, `任务列表共 ${count} 页。`);
        const lines = jobs.slice((page - 1) * 8, page * 8).map(j =>
            `${j.id} ${status[j.state]} · ${kindName(j.spec)} ${clip(j.spec.text.replace(/\s+/gu, ' '), 28)}${j.delivery === 'unsent' ? '（待查看）' : ''}`);
        return this.respond(e, [`本会话的任务 ${page}/${count}`, ...lines, `发 ${this.chatPrefix}任务 状态 T编号 查看详情。`].join('\n'));
    }
    async create(e, a, spec, mid, draft, entry) {
        this.checkSpec(spec);
        if (spec.kind !== 'reminder') checkDestination(spec.text, a.group);
        const now = this.now();
        if (draft) {
            if (!a.master && this.jobs.some(j => j.owner.uid === a.uid && j.state === 'draft')) throw new TaskError('你有一份待确认任务，请先确认或取消，10 分钟后自动失效。');
        } else this.checkLimit(a);
        const key = 'T' + this.store.data.next;
        const changes = {};
        this.mark(changes, a, key, mid, !draft);
        this.store.commit({ id: key, state: draft ? 'draft' : 'accepting', owner: a, spec, created: now,
            updated: now, due: spec.at, failures: 0, runs: 0 }, changes);
        this.materials.bind(key, entry);
        if (draft) {
            this.schedule();
            return this.respond(e, '我可以按下面的方式处理。还没有开始执行。\n' + detail(this.get(key), now, this.chatPrefix));
        }
        await this.accept(e, key);
    }
    async accept(e, key) {
        const job = this.get(key), spec = job.spec;
        const when = spec.kind === 'watch' ? `先记录当前页面，之后${spec.label}检查。` :
            job.context && job.due > this.now() ? `补充已收到，最早 ${taskTime(job.due)}（北京时间）继续。` :
            spec.label ? `${spec.every ? spec.label + '，首次 ' : ''}${taskTime(job.due)}（北京时间）` : '完成后在这里回复。';
        const ack = `${key} · ${kindName(spec)}已受理。${when}\n${this.chatPrefix}任务 状态 ${key} 或 ${this.chatPrefix}任务 取消 ${key}` +
            (spec.material ? `\n短时追问用 ${this.chatPrefix}任务 追问 ${key} 加问题。` : '');
        const sent = await this.respond(e, ack);
        if (!this.active || this.get(key)?.state !== 'accepting') return;
        this.update(key, j => {
            j.state = sent ? 'waiting' : 'paused';
            if (!sent) j.note = '启动回执未送达，请手动继续。';
        });
        if (sent) {
            if (!spec.every && (!spec.label || job.due <= this.now())) {
                this.live.set(key, { reply: text => e.reply(text, true), expires: this.now() + ACTIVE_MS + 2 * MINUTE });
            } else if (e.qqbot && job.due - this.now() < 55 * MINUTE) {
                const contact = e.group_id ? e.group : e.friend;
                if (contact?.sendMsg) this.live.set(key, { reply: text => contact.sendMsg(text), expires: this.now() + 55 * MINUTE });
            }
        }
        this.schedule();
    }
    async control(e, a, mid, op, key, extra) {
        const job = this.get(key);
        if (!job || !owns(a, job.owner)) throw new TaskError('当前会话中没有你的这个任务。');
        if (extra && !['补充', '追问', '结果'].includes(op)) throw new TaskError('任务编号后有多余内容，未执行操作。');
        if (['查看', '状态', '进度'].includes(op)) return this.respond(e, detail(job, this.now(), this.chatPrefix));
        if (op === '结果') return this.respond(e, resultPage(job, extra ? Number(extra) : 1, this.chatPrefix));
        if (op === '追问') {
            if (!job.result || !extra) throw new TaskError(`请对已有结果的任务提问，例如 ${this.chatPrefix}任务 追问 T1 具体依据是什么`);
            if (extra.length > 3000) throw new TaskError('追问请控制在 3000 字内。');
            const spec = { kind: job.spec.kind === 'write' || offlineOnly(extra) ? 'write' : 'auto', text: extra, at: this.now(),
                every: 0, label: '', reference: clip(job.result, 4200) };
            if (job.spec.material) {
                checkMaterialQuestion(extra);
                delete spec.reference;
                spec.material = { ...job.spec.material, follow: key };
                return this.create(e, a, spec, mid, false, this.materials.get(key, a));
            }
            checkInput(spec.kind, extra);
            return this.create(e, a, spec, mid, false);
        }
        if (['取消', '停止', '删除', '暂停'].includes(op)) return this.stop(e, a, mid, job, op);
        if (job.state === 'cancelled' && job.note === expiredMaterial) throw new TaskError(expiredMaterial, 'EXPIRED');
        const valid = { 确认: 'draft', 补充: 'input', 继续: 'paused', 恢复: 'paused', 重试: 'failed' };
        if (job.state !== valid[op]) throw new TaskError(`${key} 当前${status[job.state]}，不能${op}。`);
        if (op === '补充' && (!extra || extra.length + job.spec.text.length > 2900)) throw new TaskError('请附上补充内容，总长度不超过 2900 字。');
        if (job.spec.material) this.materials.get(key, a);
        if (op === '补充') {
            checkDestination(extra, a.group);
            if (job.spec.material) checkMaterialQuestion(extra);
            else checkInput(job.spec.kind, extra);
        }
        // 等待澄清时可以立即收下用户的答复。付费执行仍等待同一个人的冷却和空闲槽位。
        if (op !== '补充') this.checkLimit(a, key);
        const resumeAt = this.now() + Math.max(0, this.cool(a));
        this.checkSpec(job.spec);
        if (!a.master && job.spec.every && job.spec.every < MINUTE) throw new TaskError('当前身份不能使用这个重复间隔。');
        if (op === '确认' && job.spec.label && !job.spec.every && job.due <= this.now()) throw new TaskError('原定时间已过，请重新指定。');
        this.update(key, (j, data) => {
            j.owner.master = a.master;
            if (op === '补充') {
                if (j.spec.kind === 'auto' && offlineOnly(extra)) j.spec.kind = 'write';
                j.spec.text += '\n委托人补充：' + extra;
            }
            if (op === '补充') j.due = resumeAt;
            else if (op === '重试' || j.due < this.now()) j.due = this.now();
            j.state = 'accepting';
            j.failures = 0;
            delete j.note;
            delete j.delivery;
            delete j.question;
            this.mark(data, a, key, mid, true);
        });
        this.abort(key);
        return this.accept(e, key);
    }

    stop(e, a, mid, job, op) {
        const key = job.id, remove = op === '删除', pause = op === '暂停';
        if (!remove && final.has(job.state) && job.delivery !== 'pending') throw new TaskError('该任务已结束。需要移除记录请使用删除。');
        if (pause && ['draft', 'input', 'paused'].includes(job.state)) throw new TaskError('此任务当前未在执行。');
        this.update(key, (j, changes) => {
            this.mark(changes, a, key, mid, false);
            if (remove) changes.remove = true;
            else {
                stopRun(j);
                j.state = pause ? 'paused' : 'cancelled';
                delete j.question;
                delete j.context;
                delete j.waitingForRoster;
                delete j.delivery;
                delete j.note;
            }
        });
        this.abort(key);
        if (!pause) this.materials.sources.delete(key);
        this.schedule();
        return this.respond(e, `${key} 已${remove ? '删除' : pause ? '暂停' : '取消'}。${job.delivery === 'sending' ? '已提交的消息可能仍会送达。' : ''}`);
    }

    bot(a) {
        const bot = this.lookupBot?.(a.bot) || this.memory.bots.get(a.bot);
        return id(bot?.uin || bot?.self_id) === a.bot ? bot : null;
    }
    routeValid(a) {
        const bot = this.bot(a);
        if (!bot) return false;
        try {
            if (a.rawUser && id(bot.mappedUser?.(a.rawUser) ?? a.rawUser) !== a.uid) return false;
            if (a.rawGroup && id(bot.mappedGroup?.(a.rawGroup) ?? a.rawGroup) !== a.group) return false;
        } catch { return false; }
        if (!a.group) return true;
        const group = this.memory.roster.data.groups[scope(a)];
        return group?.botPresent !== false && group?.members?.[a.uid]?.status !== 'left';
    }
    abort(key) {
        this.work.get(key)?.controller.abort();
        this.live.delete(key);
        this.delay.delete(key);
    }
    park(key, reason) {
        this.update(key, job => {
            stopRun(job);
            if (job.state === 'draft') job.state = 'cancelled';
            else if (!final.has(job.state) && job.state !== 'input') job.state = 'paused';
            job.note = reason;
            delete job.waitingForRoster;
            if (['sending', 'pending'].includes(job.delivery)) job.delivery = 'unsent';
        });
        this.abort(key);
    }
    // 成员退出、机器人离群时只撤销相关的任务，不让无关成员进群打断正在进行的调研。
    notice(e) {
        const group = id(e.group_id), bot = id(e.self_id || e.bot?.uin), user = id(e.user_id);
        if (!group || !['decrease', 'group_decrease'].includes(e.notice_type === 'group' ? e.sub_type : e.notice_type)) return;
        this.materials.forget(a => a.group === group && a.bot === bot && (a.uid === user || bot === user));
        for (const { owner, controller } of this.intents.values()) {
            if (owner.group === group && owner.bot === bot && (owner.uid === user || bot === user)) controller.abort();
        }
        for (const job of this.jobs) {
            const a = job.owner;
            if (a.group !== group || a.bot !== bot || (a.uid !== user && bot !== user) ||
                final.has(job.state) && !['sending', 'pending'].includes(job.delivery)) continue;
            try { this.park(job.id, '成员或机器人已离群，暂停任务。'); }
            catch { this.abort(job.id); }
        }
        this.schedule();
    }
    reset(e) {
        const a = actor(e);
        this.materials.forget(owner => owns(a, owner));
        for (const { owner, controller } of this.intents.values()) if (owns(a, owner)) controller.abort();
        for (const job of this.jobs) {
            if (!owns(a, job.owner) || job.spec.label || !['accepting', 'waiting', 'running'].includes(job.state) && job.delivery !== 'pending') continue;
            try { this.park(job.id, '发起人已重置对话，手动继续可重新执行。'); }
            catch { this.abort(job.id); }
        }
        this.schedule();
    }
    due(job) {
        if (this.work.has(job.id)) return Infinity;
        const pending = job.delivery === 'pending';
        if (!pending && !['waiting', 'running'].includes(job.state)) return Infinity;
        const a = job.owner;
        if (!pending && !a.master) {
            const active = [...this.work.values()].filter(x => !x.master);
            if (active.length >= 3 || active.some(x => x.uid === a.uid)) return Infinity;
        }
        let at = pending || job.state === 'running' ? 0 : job.due;
        if (!pending && !a.master && job.state !== 'running') {
            const start = this.store.data.rates[ownerKey(a)]?.started;
            if (Number.isFinite(start)) at = Math.max(at, start + MINUTE);
        }
        return Math.max(at, this.delay.get(job.id) || 0);
    }
    schedule() {
        this.clearTimer(this.timer);
        if (!this.active || this.store.blocked || !this.jobs.length) return;
        let at = this.lastCleanup + 60 * MINUTE;
        for (const job of this.jobs) {
            at = Math.min(at, this.due(job));
            if (job.state === 'draft') at = Math.min(at, job.created + 10 * MINUTE);
        }
        const ms = Math.max(0, at - this.now());
        this.timer = this.setTimer(() => { void this.tick(); }, ms);
        this.timer?.unref?.();
    }
    async tick() {
        if (!this.active || this.store.blocked) return;
        const started = [];
        try {
            this.cleanup();
            const now = this.now();
            for (const [key, item] of this.live) if (item.expires < now) this.live.delete(key);
            const queue = this.jobs.slice().sort((a, b) => a.due - b.due);
            for (const job of queue) {
                if (this.due(job) > now) continue;
                const a = job.owner;
                if (this.muted(scope(a)) || !this.bot(a)) {
                    this.delay.set(job.id, now + 5000);
                    continue;
                }
                this.delay.delete(job.id);
                const controller = new AbortController();
                const work = { controller, uid: a.uid, master: a.master };
                this.work.set(job.id, work);
                const promise = Promise.resolve().then(() => this.process(job.id, controller))
                    .catch(() => {
                        if (!this.active || controller.signal.aborted) return;
                        this.delay.set(job.id, this.now() + MINUTE);
                        this.logger.error?.(`[呱瓜任务] ${job.id} 处理异常，已保留检查点，稍后重试。`);
                    }).finally(() => {
                        controller.abort();
                        this.work.delete(job.id);
                        this.schedule();
                    });
                work.promise = promise;
                started.push(promise);
            }
            this.schedule();
        } catch {
            this.logger.error?.('[呱瓜任务] 调度异常，请检查任务文件。');
            this.clearTimer(this.timer);
            this.timer = this.setTimer(() => { void this.tick(); }, MINUTE);
            this.timer?.unref?.();
        }
        await Promise.allSettled(started);
    }

    async process(key, controller) {
        const { signal } = controller;
        const job = this.get(key);
        if (!job || !this.active || signal.aborted) return;
        const a = job.owner;
        const valid = () => this.active && !this.store.blocked && !signal.aborted && this.routeValid(a);
        if (!this.routeValid(a)) return this.park(key, '原绑定或成员资格已变化，已暂停。');
        if (a.group && !a.rawGroup) {
            // 新进程中个人入口的定时任务先核对群成员，不能按磁盘旧名单授权。
            await this.memory.roster.ensure({ self_id: a.bot, bot: this.bot(a), group_id: a.group, user_id: a.uid });
            if (signal.aborted || !this.active) return;
            if (!valid()) return this.park(key, '群成员资格已变化，已暂停。');
            if (!this.memory.roster.ids(a.bot, a.group).includes(a.uid)) {
                // 名单读取超时且近期没有本人的真实消息时，先不调模型或网页，也不认定已经离群。
                if (!job.waitingForRoster) this.update(key, j => { j.waitingForRoster = true; });
                this.delay.set(key, this.now() + MINUTE);
                return;
            }
        }
        if (this.muted(scope(a))) { this.delay.set(key, this.now() + 5000); return; }
        if (job.delivery === 'pending') return this.deliver(key, signal);
        const run = structuredClone(job.run || { ...clock(this.now()), ...job.context });
        this.update(key, (j, data) => {
            if (j.state !== 'running' && !a.master) this.markRate(data, a, 'started', run.started);
            j.run = structuredClone(run);
            delete j.waitingForRoster;
            delete j.context;
            j.state = 'running';
            j.stage = '准备执行';
            delete j.note;
            delete j.delivery;
        });
        const current = () => valid() && this.get(key)?.state === 'running';
        const save = stage => {
            if (!current()) throw new TaskError('任务已失效。', 'CANCELLED');
            this.update(key, j => { j.stage = stage; j.run = structuredClone(run); });
        };
        let output, failure;
        const execution = new AbortController();
        const executionSignal = AbortSignal.any([signal, execution.signal]);
        try {
            if (run.deadline <= this.now()) throw new TaskError('本轮已超时，可手动重试。', 'TIMEOUT');
            const execute = async () => {
                let spec = job.spec;
                if (spec.material) {
                    save(spec.material.type === 'file' ? '读取指定文件' : '整理本群近期消息');
                    const prior = spec.material.follow && this.get(spec.material.follow);
                    const previousAnswer = prior && owns(prior.owner, a) ? clip(prior.result, 650) : '';
                    const { reference, coverage, partial, localText } = await this.materials.prepare(job, executionSignal, previousAnswer);
                    if (!current() || executionSignal.aborted) throw new TaskError('任务已停止。', 'CANCELLED');
                    if (localText) return { text: localText };
                    // 资料只注入这一次推理。不能写回任务、执行检查点或长期记忆。
                    spec = { ...spec, reference, coverage, partial, previousAnswer };
                }
                const result = await executeTask({ spec, state: run, previous: job.snapshot, model: this.model,
                    complete: this.complete, web: this.web, webEnabled: this.webEnabled, signal: executionSignal, current, save, now: this.now });
                if (spec.material && result.text) result.text = spec.coverage + '\n' + checkLabels(result.text, spec.reference);
                return result;
            };
            output = await waitBounded(execute(), run.deadline - this.now(), this, signal);
            if (run.deadline <= this.now()) throw new TaskError('本轮已超时，可手动重试。', 'TIMEOUT');
        } catch (err) {
            if (err?.code === 'STORE') throw err;
            failure = err instanceof TaskError ? err : new TaskError(err?.code === 'MODEL_OUTPUT_TRUNCATED' ?
                '输出仍被截断，未采用不完整结果。请缩小任务范围。' : '本次请求没有成功，稍后可重试。', 'REQUEST');
        } finally { execution.abort(); }
        if (!this.active || signal.aborted) return;
        if (!current()) return this.park(key, '原绑定或成员资格已变化，停止本次任务。');
        const now = this.now();
        this.update(key, j => {
            stopRun(j);
            j.runs++;
            const next = nextOccurrence(j.spec.firstCheck ?? j.spec.at, j.spec.every, now);
            if (failure) {
                j.failures++;
                j.note = failure.message;
                j.state = !next ? 'failed' : j.failures >= 3 ? 'paused' : 'waiting';
                if (next) j.due = Math.max(next, now + j.failures * MINUTE);
                if (j.state !== 'waiting' || j.failures === 1) j.delivery = 'pending';
            } else if (output.question) {
                j.question = output.question;
                const { sources, material, seen, provider } = run;
                j.context = { sources, material, seen, provider, clarification: output.question };
                j.state = 'input';
                j.delivery = 'pending';
            } else {
                j.failures = 0;
                if (output.snapshot) {
                    j.snapshot = output.snapshot;
                    j.note = `已检查 ${j.runs} 次${output.partial ? '，仅检查已读取的正文节选' : ''}`;
                }
                if (output.text) { j.result = output.text; j.resultAt = now; }
                j.state = next ? 'waiting' : 'done';
                if (next) j.due = next;
                if (!output.silent) j.delivery = 'pending';
            }
        });
        const after = this.get(key);
        const missing = run.calls && !run.input && !run.output;
        this.logger[failure ? 'warn' : 'info']?.(`[呱瓜任务] ${key} ${status[after.state]} 模型=${run.calls} 搜索=${run.searches} 读取=${run.fetches}` +
            (run.tools ? ` 搜索正文=${run.indexReads || 0} 网页失败=${run.webFailures || 0} 重试=${run.retries || 0} 换源=${+!!run.switched} 无进展停止=${+!!run.noProgress}` : '') +
            ` 输入token=${missing ? '?' : run.input} 输出token=${missing ? '?' : run.output} 推理token=${run.reasoning ?? (run.calls ? '?' : 0)}` +
            ` 耗时=${now - run.started}ms${failure ? ' 原因=' + failure.code : ''}`);
        if (after.delivery === 'pending') await this.deliver(key, signal);
    }

    async deliver(key, signal) {
        const job = this.get(key), a = job.owner;
        if (!this.active || signal.aborted || job.delivery !== 'pending') return;
        if (this.muted(scope(a))) { this.delay.set(key, this.now() + 5000); return; }
        const live = this.live.get(key);
        const target = this.bot(a);
        const body = job.question ? `${key} 需要你补充\n${job.question}\n${this.chatPrefix}任务 补充 ${key} 内容` :
            job.failures ? `${key} ${job.state === 'paused' ? '连续失败，已暂停' : '本轮未完成'}。${job.note}` : resultPage(job, 1, this.chatPrefix);
        const canSend = () => {
            if (signal.aborted || !this.active || this.muted(scope(a)) || !this.routeValid(a) || this.bot(a) !== target) return false;
            if (!a.group) return true;
            // 官方适配器只提供局部成员缓存。仅对显式委托的原始群地址交付，绑定变更和离群单独否决。
            if (a.rawGroup && a.rawUser) return true;
            return this.memory.roster.ids(a.bot, a.group).includes(a.uid);
        };
        const e = { self_id: a.bot, user_id: a.uid, group_id: a.group };
        const token = { ...this.memory.token(e), valid: canSend };
        let sent = false;
        try {
            if (canSend()) await waitBounded(this.memory.deliver(token, async () => {
                if (!canSend()) return;
                this.update(key, j => { j.delivery = 'sending'; });
                let send;
                if (live && live.expires > this.now()) send = live.reply;
                else {
                    const dest = a.group ? target.pickGroup?.(a.rawGroup || a.group) :
                        target.pickUser?.(a.rawUser || a.uid) || target.pickFriend?.(a.rawUser || a.uid);
                    if (dest?.sendMsg) send = text => dest.sendMsg(text);
                }
                if (!send || !canSend()) return;
                sent = !failed(await waitBounded(send(taskText(body)), 12000, this, signal));
            }), 25000, this, signal);
        } catch { /* 超时与不确定回执绝不改投另一入口。 */ }
        if (!this.active || signal.aborted) return;
        if (this.muted(scope(a)) && this.get(key)?.delivery === 'pending') {
            this.delay.set(key, this.now() + 5000);
            return;
        }
        this.live.delete(key);
        this.update(key, j => {
            j.delivery = sent ? 'sent' : 'unsent';
            delete j.waitingForRoster;
            if (!sent && j.state === 'waiting' && j.spec.every) {
                j.state = 'paused';
                j.note = '未能确认送达，已暂停后续执行。请在原会话查看结果后手动继续。';
            }
        });
        if (!sent) this.logger.warn?.(`[呱瓜任务] ${key} 未能确认送达，结果保留在原会话。`);
    }
}
