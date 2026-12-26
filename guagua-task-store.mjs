import * as fs from 'node:fs';
import { join } from 'node:path';
import { TaskError, kinds, publicLink, TASK_LIMITS } from './guagua-task-plan.mjs?rev=tasks-4';

export const status = { accepting: '正在受理', draft: '待确认', waiting: '等待执行', running: '执行中', input: '等待补充',
    paused: '已暂停', done: '已完成', failed: '失败', cancelled: '已取消' };
const publicId = /^[-\w.]{1,180}$/u;
const jobId = /^T[1-9]\d*$/u;
const hashKey = /^[a-f0-9]{32}$/u;
const natural = value => Number.isSafeInteger(value) && value >= 0;
const time = value => natural(value) && value < 8640000000000000 - 86400000;
const rate = v => v && (time(v.started) || time(v.accepted)) &&
    (v.started === undefined || time(v.started)) && (v.accepted === undefined || time(v.accepted));
const receipt = v => v && jobId.test(v.key) && time(v.at);
const records = (obj, valid) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.entries(obj).every(([k, v]) => hashKey.test(k) && valid(v));

export function validActor(a) {
    if (!a || typeof a.master !== 'boolean' || a.bot === a.uid ||
        ![a.bot, a.uid, a.group, a.rawUser, a.rawGroup].every(v => typeof v === 'string') ||
        !publicId.test(a.bot) || !publicId.test(a.uid) || a.group && !publicId.test(a.group)) return false;
    if (!/^qqbot_\d+$/u.test(a.bot)) return !a.rawUser && !a.rawGroup;
    const route = (raw, kind) => publicId.test(raw) && raw.startsWith(a.bot + '_' + kind + '_') &&
        raw.length > a.bot.length + kind.length + 2;
    return (route(a.rawUser, 'c2c') || a.group && route(a.rawUser, 'member')) &&
        (a.group ? route(a.rawGroup, 'group') : !a.rawGroup);
}
function validSources(run) {
    return Array.isArray(run.material) && Array.isArray(run.sources) && Array.isArray(run.seen) &&
        run.sources.every(s => s?.url && s.url === publicLink(s.url));
}
function validRun(run) {
    return run && time(run.started) && time(run.deadline) && run.deadline > run.started &&
        ['calls', 'tools', 'searches', 'fetches', 'input', 'output'].every(k => natural(run[k])) &&
        run.calls <= TASK_LIMITS.calls && run.tools <= TASK_LIMITS.tools && run.searches + run.fetches === run.tools &&
        validSources(run);
}
function validMaterial(spec, owner) {
    const m = spec.material;
    if (m === undefined) return true;
    return !!m && spec.kind === 'write' && !spec.every && !spec.label && spec.reference === undefined &&
        Object.keys(m).every(k => ['type', 'count', 'follow'].includes(k)) &&
        (m.follow === undefined || typeof m.follow === 'string' && jobId.test(m.follow)) &&
        (m.type === 'file' ? m.count === undefined : ['digest', 'todo'].includes(m.type) && !!owner.group &&
            Number.isInteger(m.count) && m.count >= 1 && m.count <= 100);
}
function validJob(job) {
    const spec = job?.spec;
    return jobId.test(job?.id) && validActor(job.owner) && Object.hasOwn(status, job.state) &&
        time(job.created) && time(job.updated) && time(job.due) && natural(job.runs) && natural(job.failures) &&
        (job.delivery === undefined || ['pending', 'sending', 'sent', 'unsent'].includes(job.delivery)) &&
        (job.result === undefined || typeof job.result === 'string' && time(job.resultAt)) &&
        (!job.context || validSources(job.context) &&
            Object.keys(job.context).every(key => ['sources', 'material', 'seen', 'provider', 'clarification'].includes(key))) &&
        (job.state === 'running' ? validRun(job.run) : !job.run) &&
        spec && Object.hasOwn(kinds, spec.kind) && typeof spec.text === 'string' && spec.text.length > 0 && spec.text.length <= 3000 &&
        typeof spec.label === 'string' && time(spec.at) && natural(spec.every) && validMaterial(spec, job.owner) &&
        (spec.every === 0 || spec.every >= (job.owner.master ? 1000 : 60000)) &&
        (spec.kind !== 'watch' || spec.every && spec.url && publicLink(spec.url) === spec.url && time(spec.firstCheck));
}
function validSnapshot(data) {
    return data?.version === 1 && natural(data.seq) && natural(data.next) && data.next > 0 &&
        Array.isArray(data.jobs) && data.jobs.every(j => validJob(j) && Number(j.id.slice(1)) < data.next) &&
        new Set(data.jobs.map(j => j.id)).size === data.jobs.length &&
        records(data.rates, rate) && records(data.receipts, receipt);
}

function apply(data, entry) {
    if (entry?.seq !== data.seq + 1 || !validJob(entry.job) ||
        (entry.rate && !records(entry.rate, rate)) || (entry.receipt && !records(entry.receipt, receipt))) throw Error('INVALID');
    const index = data.jobs.findIndex(j => j.id === entry.job.id);
    if (index >= 0) data.jobs[index] = entry.job;
    else {
        if (entry.job.id !== 'T' + data.next) throw Error('INVALID_ID');
        data.next++;
        data.jobs.push(entry.job);
    }
    Object.assign(data.rates, entry.rate);
    Object.assign(data.receipts, entry.receipt);
    data.seq = entry.seq;
}

// 仅供单个云崽进程持有。第一行是完整快照，后续每行同时提交一个任务、限速与去重回执。
// 进程中断只可能留下最后一行未写完。完整行损坏、序号断裂、其他进程换文件都停止执行，不能回滚到旧任务重复发送。
export class TaskStore {
    static revision = 'tasks-4';
    constructor(directory, logger = console) {
        this.file = join(directory, 'guagua-tasks.jsonl');
        this.logger = logger;
        this.data = { version: 1, seq: 0, next: 1, jobs: [], rates: {}, receipts: {} };
        this.rows = this.bytes = 0;
        try {
            if (!fs.existsSync(this.file)) {
                if (fs.existsSync(this.file + '.bak')) this.block();
                return;
            }
            const lines = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/u, '').split('\n');
            const incomplete = lines.pop();
            const data = JSON.parse(lines.shift());
            if (!validSnapshot(data)) throw Error('INVALID');
            for (const line of lines) {
                apply(data, JSON.parse(line));
                this.bytes += Buffer.byteLength(line) + 1;
            }
            this.rows = lines.length;
            this.stamp = this.signature();
            if (incomplete) {
                this.logger.warn?.('[呱瓜任务] 发现未提交的尾行，保留备份，从最后完整记录恢复。');
                this.snapshot(data);
            } else this.data = data;
        } catch { this.block(); }
    }
    signature() {
        const stat = fs.statSync(this.file, { throwIfNoEntry: false });
        return stat && [stat.ino, stat.size, stat.mtimeMs].join(':');
    }
    block() {
        this.blocked = true;
        this.logger.error?.('[呱瓜任务] 任务文件异常或已被替换，停止执行，请核对 guagua-tasks.jsonl 与备份后重启。');
    }
    guard() {
        if (this.blocked) throw new TaskError('任务文件异常，已暂停处理。', 'STORE');
        if (this.stamp !== this.signature()) {
            this.block();
            throw new TaskError('任务文件发生外部变化，请先核对。', 'STORE');
        }
    }
    snapshot(data) {
        const temp = this.file + '.' + process.pid + '.tmp';
        try {
            this.guard();
            if (!validSnapshot(data)) throw Error('INVALID');
            fs.writeFileSync(temp, JSON.stringify(data) + '\n', { encoding: 'utf8', mode: 0o600, flush: true });
            if (this.stamp) fs.copyFileSync(this.file, this.file + '.bak');
            fs.renameSync(temp, this.file);
            this.stamp = this.signature();
            this.data = data;
            this.rows = this.bytes = 0;
        } catch {
            try { fs.unlinkSync(temp); } catch { /* 没有写入临时文件。 */ }
            throw new TaskError('无法写入任务快照，原记录已保留。', 'STORE');
        }
    }
    change(edit) {
        const data = structuredClone(this.data);
        edit(data);
        data.seq++;
        this.snapshot(data);
    }
    commit(job, changes = {}) {
        const entry = { ...changes, seq: this.data.seq + 1, job };
        // 删除立即重建，正常运行定期合并，避免每个模型步骤反复复制全部历史结果。
        if (!this.stamp || changes.remove || this.rows >= 512 || this.bytes >= 2 * 1024 * 1024) {
            const data = structuredClone(this.data);
            apply(data, entry);
            if (changes.remove) data.jobs = data.jobs.filter(j => j.id !== job.id);
            this.snapshot(data);
            return;
        }
        try {
            this.guard();
            if (!validJob(job)) throw Error('INVALID');
            const line = JSON.stringify(entry) + '\n';
            const flush = job.delivery === 'sending' || ['accepting', 'paused', 'cancelled'].includes(job.state);
            fs.appendFileSync(this.file, line, { encoding: 'utf8', mode: 0o600, flush });
            this.stamp = this.signature();
            apply(this.data, entry);
            this.rows++;
            this.bytes += Buffer.byteLength(line);
        } catch {
            if (!this.blocked) this.block();
            throw new TaskError('任务保存失败，未确认本次操作，请检查磁盘和任务文件。', 'STORE');
        }
    }
}
