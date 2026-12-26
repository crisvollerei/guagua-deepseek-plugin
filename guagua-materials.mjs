import http from 'node:http';
import https from 'node:https';
import { TaskError, taskTime, checkInput } from './guagua-task-plan.mjs?rev=tasks-4';
import { documentType, MAX_FILE, readDocument } from './guagua-documents.mjs?rev=tasks-4';

const MIN = 60000, MAX_CONTEXT = 7200;
const fileHelp = '请引用一个文件提问，或在自己上传后 5 分钟内直接问。支持 TXT、MD、CSV、TSV、LOG、JSON、文字版 PDF、DOCX、XLSX，单个不超过 8 MB。';
export const expiredMaterial = '临时材料已失效，请重新引用文件或重新发起群总结、待办。';
const unavailable = '未能读取这份附件。下载地址可能已失效，请重新上传后再试。';
const fail = (message, code = 'MATERIAL') => new TaskError(message, code);
const id = v => v == null ? '' : String(v);
const scope = a => JSON.stringify([a.bot, a.group, a.uid, a.rawGroup, a.rawUser]);
const textId = v => typeof v === 'string' || typeof v === 'number' ? String(v) : '';
const stop = signal => { if (signal?.aborted) throw fail('任务已停止。', 'CANCELLED'); };
function bounded(call, signal, ms = 4500) {
    stop(signal);
    return new Promise((resolve, reject) => {
        const finish = (fn, value) => {
            signal.removeEventListener('abort', cancel);
            clearTimeout(timer);
            fn(value);
        };
        const cancel = () => finish(reject, fail('任务已停止。', 'CANCELLED'));
        const timer = setTimeout(() => finish(reject, fail('读取本会话的消息超时，请稍后再试。')), ms);
        signal.addEventListener('abort', cancel, { once: true });
        Promise.resolve().then(() => { stop(signal); return call(); })
            .then(value => finish(resolve, value), () => finish(reject, fail('接入端未能返回这条消息，请重新引用或上传。')));
    });
}
// 只接收适配器提供的结构化文件段。聊天里手写的 URL、CQ 码和本地路径一律不能作为下载入口。
function attachments(message) {
    if (!Array.isArray(message)) return [];
    return message.filter(p => p?.type === 'file').slice(0, 2).map(p => {
        const file = p.data && typeof p.data === 'object' ? p.data : p;
        const raw = textId(file.file);
        const url = textId(file.url) || (/^(?:https?:)?\/\//iu.test(raw) ? raw : '');
        return {
            name: textId(file.name || file.file_name || file.filename || (raw && !/[\\/]/u.test(raw) ? raw : '')).slice(0, 512),
            fileId: textId(file.file_id || file.fid || file.id).slice(0, 1024),
            url: url.length <= 8192 ? url : '', size: Number(file.size ?? file.file_size) || 0,
            busid: Number(file.busid ?? file.bus_id)
        };
    });
}
function one(files) {
    if (!files.length) throw fail(fileHelp);
    if (files.length !== 1) throw fail('请一次只引用或上传一个文件，避免读错。');
    const file = files[0];
    if (file.size > MAX_FILE) throw fail('文件超过 8 MB，请截取需要的部分后重发。');
    try { file.format = documentType(file.name); }
    catch (error) { throw fail(error.message); }
    if (!file.url && !file.fileId) throw fail(unavailable);
    return file;
}
export function attachmentURL(value) {
    let u;
    try { u = new URL(value.startsWith('//') ? 'https:' + value : value); }
    catch { throw fail(unavailable); }
    if (value.length > 8192 || !['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port ||
        !/^(?:[a-z0-9-]+\.)+(?:qq\.com(?:\.cn)?|qpic\.cn|gtimg\.com|weiyun\.com|qqbot\.cn)$/iu.test(u.hostname)) throw fail(unavailable);
    return u;
}
async function download(url, parent, hops = 0, signal = AbortSignal.any([parent, AbortSignal.timeout(15000)])) {
    stop(signal);
    const res = await new Promise((resolve, reject) => {
        const client = url.protocol === 'https:' ? https : http;
        client.get(url, { signal, agent: false, headers: { 'Accept-Encoding': 'identity' } }, resolve).once('error', reject);
    });
    try {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 2) {
            const target = attachmentURL(new URL(res.headers.location, url).href);
            if (url.protocol === 'https:' && target.protocol !== 'https:') throw fail(unavailable);
            return download(target, parent, hops + 1, signal);
        }
        if (res.statusCode !== 200 || res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity' ||
            /(?:text\/html|application\/xhtml)/iu.test(res.headers['content-type'])) throw fail(unavailable);
        const total = Number(res.headers['content-length']);
        if (total > MAX_FILE) throw fail('文件超过 8 MB，请拆分后重发。');
        let length = 0;
        const chunks = [];
        for await (const chunk of res) {
            length += chunk.length;
            if (length > MAX_FILE) throw fail('文件超过 8 MB，请拆分后重发。');
            chunks.push(chunk);
        }
        if (!res.complete || !length || (Number.isFinite(total) && total !== length)) throw fail(unavailable);
        return Buffer.concat(chunks);
    } finally { res.destroy(); }
}
async function fetchFile(f, a, bot, signal, fetchBytes) {
    let address = f.url;
    if (!address && f.fileId && !a.rawUser && typeof bot?.sendApi === 'function') {
        const args = { file_id: f.fileId };
        if (a.group) {
            args.group_id = Number(a.group);
            if (Number.isSafeInteger(f.busid) && f.busid >= 0) args.busid = f.busid;
        }
        const result = await bounded(() => bot.sendApi(a.group ? 'get_group_file_url' : 'get_private_file_url', args), signal);
        if (Number(result?.retcode) || result?.status === 'failed') throw fail(unavailable);
        address = textId(result?.data?.url ?? result?.url);
    }
    const url = attachmentURL(address);
    stop(signal);
    let bytes;
    try { bytes = await fetchBytes(url, signal); }
    catch (err) { throw err instanceof TaskError ? err : fail(unavailable, 'DOWNLOAD'); }
    stop(signal);
    try { return await readDocument(bytes, f.format, signal); }
    catch (err) {
        const known = ['SIZE', 'LIMIT', 'DAMAGED', 'EMPTY', 'PASSWORD', 'DEPENDENCY', 'TIMEOUT', 'CANCELLED'];
        throw known.includes(err.code) ? fail(err.message, 'DOCUMENT_' + err.code) : fail('无法解析这个文件，请尝试另存为 TXT 或 CSV。');
    }
}
async function quotedFile(e, a, signal, fileQuote) {
    const expected = id(e.reply_id || e.message?.find?.(part => part?.type === 'reply')?.id ||
        e.source?.message_id || e.reply_to?.message_id || e.source?.id);
    const supplied = a.rawUser && Array.isArray(e.source?.message);
    const quoted = supplied ? e.source : fileQuote || (typeof e.getReply === 'function' ? await bounded(() => e.getReply(), signal) : null);
    const sender = id(quoted?.user_id || quoted?.sender?.user_id);
    const bot = id(quoted?.self_id || quoted?.bot?.uin);
    const group = id(quoted?.group_id);
    if (!quoted || (expected && id(quoted.message_id ?? quoted.messageId) !== expected) || (bot && bot !== a.bot) ||
        (group && group !== a.group) || (a.group && (quoted.message_type === 'private' || !group && !supplied)) ||
        (!a.group && (quoted.message_type === 'group' || sender !== a.uid && !(sender === a.bot && id(quoted.target_id) === a.uid))) ||
        (quoted.qqbot?.groupId && quoted.qqbot.groupId !== a.rawGroup)) {
        throw fail('无法确认引用来自本会话，未读取附件。请重新引用或上传。');
    }
    return one(attachments(quoted.message));
}

// 在截取片段前清理，避免把截成两半的凭证或带签名的附件地址送去整理。
function clean(s) {
    return String(s || '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ')
        .replace(/\[CQ:[^\]]*(?:\]|$)/giu, '').replace(/(?:https?|file|ftp|smb):\/\/[^\s<>"'，。；！？、】]+/giu, '[链接]')
        .replace(/(?:sk-[\w-]{10,}|\bBearer\s+\S+|(?:authorization|api[_-]?key|password|token|secret|cookie|密码|令牌|密钥)["']?\s*[:=：]\s*[^，。；]{1,1024})/giu, '[敏感字段已隐藏]')
        .replace(/(?:qqbot_\d+_(?:member|c2c|group)_[\w.-]+|\[@用户[^\]]+\]|<@!?\w+>)/gu, '[群成员]')
        .replace(/\s+/gu, ' ').trim();
}
function groupDocument(rows, a, count, prefix, botName) {
    if (!Array.isArray(rows)) throw fail(`当前接入端没有返回本群聊天记录，未调用模型。可以引用文字发 ${prefix}任务 整理 总结要点。`, 'HISTORY');
    const available = [], seen = new Set();
    for (const row of rows) {
        if (!row || row.uid === a.bot || !row.uid || row.mid && seen.has(row.mid)) continue;
        if (row.mid) seen.add(row.mid);
        const body = row.text.replace(/^\[@用户([^\]]+)\]\s*/u, (mark, uid) => uid === a.bot ? '' : mark);
        const plain = clean(body);
        if (!plain || /^(?:[#＃/!！]|(?:\[图片\]|\[链接\]|\[文件\]|\[群成员\]|\s)+$)/u.test(plain)) continue;
        available.push({ ...row, body });
    }
    const selected = available.slice(-count);
    const names = new Map(), repeats = new Map(), blocks = [];
    for (const row of selected) {
        if (names.has(row.uid)) continue;
        let name = clean(row.name).slice(0, 24).replace(/[\[\]【】<>@:：]/gu, '');
        if (!name || /\d{5,}/u.test(name) || name === '群成员') name = '成员' + (names.size + 1);
        names.set(row.uid, name);
        repeats.set(name, (repeats.get(name) || 0) + 1);
    }
    let n = 0, partial = false;
    for (const [uid, name] of names) if (repeats.get(name) > 1) names.set(uid, name + '（成员' + (++n) + '）');
    for (const row of selected) {
        const speaker = names.get(row.uid);
        const text = clean(row.body.replace(/\[@用户([^\]]+)\]/gu,
            (_, uid) => uid === a.bot ? botName : names.has(uid) ? '@' + names.get(uid) : '[群成员]'));
        const time = Number(row.time);
        const stamp = time > 0 && time < 8640000000000 ? taskTime(time > 1e11 ? time : time * 1000).slice(5, 16) + ' ' : '';
        if (text.length > 1200) partial = true;
        blocks.push({ label: '消息' + (blocks.length + 1), number: blocks.length + 1,
            text: stamp + speaker + '：' + text.slice(0, 1200) + (text.length > 1200 ? '…' : '') });
    }
    if (!blocks.length) throw fail('在本群最近可读的消息里没有找到可整理的文字。没有调用模型。', 'HISTORY_EMPTY');
    return { format: 'chat', blocks, partial };
}

function words(question) {
    const result = new Set();
    const parts = question.normalize('NFKC').toLowerCase().replace(/(?:请你|帮我|这份|这个|文件|文档|表格|主要|内容|总结|整理|概括|提取|哪些|什么|多少|给我|关于|看一下|一下|请问|有没有|在哪里|是谁|是什么)/gu, ' ')
        .match(/[a-z0-9][a-z0-9._-]{1,40}|[\p{Script=Han}]{2,}/gu) || [];
    for (const part of parts) {
        if (result.size >= 48) break;
        if (part.length <= 32) result.add(part);
        if (/^\p{Script=Han}/u.test(part)) {
            for (let i = 0; i + 1 < part.length && result.size < 48; i++) result.add(part.slice(i, i + 2));
        }
    }
    return [...result];
}

function decimalText(column) {
    if (!column.scale) return column.sum;
    const sign = column.sum.startsWith('-') ? '-' : '';
    const digits = column.sum.slice(sign.length).padStart(column.scale + 1, '0');
    const tail = digits.slice(-column.scale).replace(/0+$/u, '');
    return sign + digits.slice(0, -column.scale) + (tail ? '.' + tail : '');
}
export function tableResult(doc, text) {
    const action = /^(?:统计|合计|求和)(?:[\s：:]+([^\r\n?？]{1,60}))?[?？]?$/u.exec(text.trim());
    if (!action || !['csv', 'tsv', 'xlsx'].includes(doc.format)) return null;
    const tables = doc.tables;
    if (!tables?.length || tables.some(t => t.unavailable)) {
        throw fail('无法可靠统计整张表。请检查表头、数据格式或公式缓存，必要时拆小后另存为 CSV。没有调用模型。', 'TABLE');
    }
    const target = action[1]?.trim().normalize('NFKC');
    const letter = /^([a-z]{1,3})列$/iu.exec(target)?.[1].toUpperCase();
    const lines = [];
    for (const table of tables) {
        const title = table.title ? '【' + clean(table.title) + '】' : '';
        if (!target) {
            lines.push(title + '非空数据行 ' + table.rows + ' 行。');
            continue;
        }
        const matches = table.columns.filter(c => letter ? c.key === letter : c.name.normalize('NFKC') === target);
        if (matches.length > 1) throw fail('找到了同名表头，请指定列号，例如 统计 B列。', 'TABLE');
        const col = matches[0];
        if (!col) continue;
        const sum = col.numbers ? '数字 ' + col.numbers + ' 项合计 ' + decimalText(col) : '无可相加的数字';
        const ignored = col.filled - col.numbers;
        lines.push(title + col.key + '列 · ' + clean(col.name) + '，非空 ' + col.filled + ' 项，' + sum +
            (ignored ? '，另有 ' + ignored + ' 项非普通数字未相加' : '') + '。');
    }
    if (!lines.length) throw fail('没有找到这一列表头。可以试试 统计 B列，或用 统计 查看数据行数。未调用模型。', 'TABLE');
    return [doc.format.toUpperCase() + ' · 本地统计，未调用模型', ...lines,
        '每表第一条非空记录作表头。' + (doc.format === 'xlsx' ? '仅统计可见数据，按原始值计算。' : '') +
        (tables.some(t => t.cached) ? '公式使用文件中的缓存值。' : '') + '不去重，不自动排除已有合计行。'].join('\n');
}

// 核对位置是否实际送给了模型，不把它当作对事实本身的核实。
export function checkLabels(text, reference) {
    const labels = new Set(Array.from(reference.matchAll(/^【([^】]+)】/gmu), part => part[1]));
    let unverified = false;
    const answer = text.replace(/【位置】\s*((?:[^【】\n]{1,32}·)?(?:消息|段|页|行)\d+(?:[-—至～]\d+)?)/gu, '【$1】')
        .replace(/【([^【】\n]{1,64})】/gu, (full, value) => {
            if (labels.has(value)) return full;
            const range = /^((?:.{1,32}·)?(?:消息|段|页|行))(\d+)(?:[-—至～](\d+))?$/u.exec(value);
            if (!range && value !== '位置') return full;
            if (range?.[3]) {
                const start = Number(range[2]), end = Number(range[3]);
                if (start <= end && end - start < labels.size &&
                    Array.from({length:end - start + 1}, (_,i) => labels.has(range[1] + (start + i))).every(Boolean)) return full;
            }
            unverified = true;
            return '';
        }).replace(/\*\*([^*\n]+)\*\*/gu, '$1').trim();
    return answer + (unverified ? '\n部分引用位置无法在本次材料中核对，已省略。' : '');
}
function requestedRange(format, text) {
    const unit = format === 'pdf' ? '页' : format === 'docx' ? '段' : '行';
    const found = new RegExp('第\\s*([0-9]{1,8})\\s*(?:' + unit + '?\\s*[-~～—至到]\\s*第?\\s*([0-9]{1,8})\\s*)?' + unit, 'u').exec(text);
    if (!found) return;
    const from = Number(found[1]), to = Number(found[2] || from);
    if (!from || from > to) throw fail('指定范围无效，请按从前到后的顺序填写起止位置。');
    return { from, to, description: '第' + from + (from === to ? '' : '–' + to) + unit };
}
function splitBlocks(doc, range) {
    const chunks = [];
    let found = false;
    for (const row of doc.blocks) {
        const inRange = !range || row.number >= range.from && row.number <= range.to;
        if (!inRange && !row.header) continue;
        if (inRange) found = true;
        const label = clean(row.label).replace(/[【】\[\]]/gu, '');
        const text = clean(row.text).replace(/【([^】]{0,64})】/gu, '〔$1〕');
        if (!text) continue;
        const size = doc.format === 'chat' ? 1400 : 640;
        for (let start = 0; start < text.length;) {
            const part = text.slice(start, start + size);
            const line = '【' + label + '】' + (start ? '…' : '') + part + (start + size < text.length ? '…' : '');
            chunks.push({ line, header: row.header && !start, index: chunks.length, inRange });
            if (start + size >= text.length) break;
            start += size - 28;
        }
    }
    if (!found || !chunks.length) throw fail('指定范围内没有读到文字，请核对文件页码、段落或行号。');
    return chunks;
}
// 按片段匹配问题、保留表头与相邻上下文；一般性总结按全文均匀抽样。
export function selectMaterial(doc, spec) {
    const chat = doc.format === 'chat', todo = spec.material.type === 'todo';
    const range = chat ? null : requestedRange(doc.format, spec.text);
    const chunks = splitBlocks(doc, range);
    const all = chunks.reduce((total, c) => total + c.line.length + 1, 0);
    const general = /^(?:概括这份文件的主要内容|简要概括最近的讨论|提取仍需跟进的事项)/u.test(spec.text);
    const terms = general ? [] : words(spec.text);
    const prior = new Set(Array.from((spec.previousAnswer || '').matchAll(/【[^】]{1,50}】/gu), m => m[0]));
    const focused = !chat && !range && (terms.length || prior.size) && !/全文|通篇|整体|摘要|梳理|总结|汇总|所有|逐项|全部|概括|概述|统计|有哪些|列出|对比/u.test(spec.text);
    const budget = focused ? 3200 : MAX_CONTEXT;
    const selected = new Set();
    let used = 0;
    function take(c, limit = budget) {
        if (c && !selected.has(c) && used + c.line.length + 1 <= limit) {
            selected.add(c);
            used += c.line.length + 1;
        }
    }
    if (all <= budget) for (const chunk of chunks) take(chunk);
    else {
        const frequency = new Map(terms.map(term => [term, 0]));
        for (const c of chunks) {
            if (c.header) take(c, 760);
            const sample = c.line.slice(c.line.indexOf('】') + 1).normalize('NFKC').toLowerCase();
            c.matches = c.inRange ? terms.filter(term => sample.includes(term)) : [];
            for (const term of c.matches) frequency.set(term, frequency.get(term) + 1);
            c.score = todo && /(?:负责|我来|截止|之前|记得|麻烦|跟进|待办|需要|完成|已经|取消|延期|改到|不用|交给|搞定|已交)/u.test(sample) ? 14 : 0;
        }
        for (const c of chunks) {
            for (const term of c.matches) {
                const rarity = Math.log1p(chunks.length / frequency.get(term));
                c.score += Math.min(term.length ** 2, 100) * rarity;
            }
        }
        if (focused && prior.size && (!chunks.some(c => c.score > 0) || /这[个项段条页]|那[个项段条页]|上面|刚才|具体一点|详细|展开|为什么/u.test(spec.text))) {
            for (const c of chunks) if (prior.has(c.line.slice(0, c.line.indexOf('】') + 1))) c.score += 30;
        }
        const ranked = chunks.filter(c => c.score > 0).sort((a, b) => b.score - a.score || (chat ? b.index - a.index : a.index - b.index));
        const hits = focused && ranked.length ? ranked.filter(c => c.score >= ranked[0].score * 0.14) : ranked;
        for (const c of hits.slice(0, 18)) take(c, Math.floor(budget * 0.72));
        if (hits.length > 18) take(hits.at(-1));
        for (const c of hits.slice(0, 4)) {
            take(chunks[c.index - 1]);
            take(chunks[c.index + 1]);
        }
        // 定位型问题只送匹配处、上下文和表头，不用无关段落填满预算。
        if (focused && hits.length && hits.length < chunks.length / 4) {
            if (chunks[0].line.length <= 150) take(chunks[0]);
            for (const c of hits) take(c);
        } else {
            take(chunks.at(-1));
            take(chunks[0]);
            for (let gap = 2; gap <= chunks.length * 2 && used < budget - 10; gap *= 2) {
                for (let k = 1; k < gap && used < budget - 10; k += 2) {
                    take(chunks[Math.floor((chunks.length - 1) * k / gap)]);
                }
            }
            if (used < budget - 10) for (const c of (chat ? [...chunks].reverse() : chunks)) take(c);
        }
    }
    const chosen = [...selected].sort((a, b) => a.index - b.index);
    const partial = doc.partial || selected.size !== chunks.length;
    const coverage = chat ? '本群可读文字 ' + chunks.length + ' 条' + (partial ? '，节选 ' + chosen.length + ' 条' : '') :
        doc.format.toUpperCase() + (doc.pages ? ' · 共 ' + doc.pages + ' 页' : '') + (range ? ' · ' + range.description : '') +
        (partial ? ' · 仅据可读节选' : ' · 已读取可用文字');
    return { coverage, reference: chosen.map(c => c.line).join('\n'), partial };
}

export function checkMaterialQuestion(text) {
    checkInput('write', text);
    if (/(?:https?|file):\/\/|(?:[a-zA-Z]:\\|\/(?:root|home|etc|tmp|var)\/)/iu.test(text)) {
        throw fail('只接受本会话的附件或群消息。请去掉问题中的路径和网址。');
    }
}
// 任务文件只保存材料类型、条数与追问编号。引用、下载地址和解析结果均限本进程、本人和原会话。
export class MaterialPool {
    constructor(now, chatPrefix = '#呱瓜', botName = '呱瓜') {
        this.now = now;
        this.chatPrefix = chatPrefix;
        this.botName = botName;
        this.recent = new Map();
        this.sources = new Map();
        this.fetchBytes = download;
    }
    sweep() {
        const now = this.now();
        for (const [key, entry] of this.recent) if (entry.until <= now) this.recent.delete(key);
        for (const [key, entry] of this.sources) if (entry.until <= now) this.sources.delete(key);
        if (!this.recent.size && !this.sources.size) { clearInterval(this.timer); this.timer = null; }
    }
    watch() {
        this.timer ??= setInterval(() => this.sweep(), MIN);
        this.timer.unref?.();
    }
    clear() {
        this.recent.clear();
        this.sources.clear();
        this.sweep();
    }
    forget(matches) {
        for (const table of [this.recent, this.sources]) {
            for (const [key, item] of table) if (matches(item.owner)) table.delete(key);
        }
    }
    remember(a, message) {
        const files = attachments(message);
        if (!files.length) return;
        this.sweep();
        const key = scope(a);
        this.recent.delete(key);
        if (this.recent.size >= 128) this.recent.delete(this.recent.keys().next().value);
        this.recent.set(key, { owner: a, files, until: this.now() + 5 * MIN });
        this.watch();
    }
    reserve(a, e, request, history) {
        const { source, text } = request;
        if (text.length > 3000) throw fail('请把问题控制在 3000 字以内。');
        checkMaterialQuestion(text);
        const direct = attachments(e.message);
        const quote = Boolean(e.reply_id || e.source || e.reply_to || e.message?.some?.(p => p?.type === 'reply'));
        let read;
        if (source.type === 'file') {
            if (direct.length && quote) throw fail('同时发现附件和引用，请只指定其中一份。');
            const specific = quote ? null : one(direct.length ? direct : this.recent.get(scope(a))?.files || []);
            const bot = e.bot;
            read = async signal => fetchFile(specific || await quotedFile(e, a, signal, request.fileQuote), a, bot, signal, this.fetchBytes);
        } else {
            if (!a.group || !history) throw fail('群总结和待办只能在需要整理的群里使用。');
            if (direct.length || quote) throw fail('群总结只读取本群可见的近期文字，请单独发指令，不要附带文件或引用。');
            if (!Number.isSafeInteger(source.count) || source.count < 1 || source.count > 100) throw fail(`请指定 1 到 100 条，例如 ${this.chatPrefix}群总结 50。`);
            read = async signal => groupDocument(await bounded(() => history(source.count), signal), a, source.count, this.chatPrefix, this.botName);
        }
        return { owner: a, read, until: this.now() + 15 * MIN };
    }
    bind(key, entry) {
        if (!entry) return;
        this.sources.set(key, entry);
        this.watch();
    }
    get(key, a) {
        this.sweep();
        const source = this.sources.get(key);
        if (!source || scope(source.owner) !== scope(a)) throw fail(expiredMaterial, 'EXPIRED');
        return source;
    }
    async prepare(job, signal, previousAnswer) {
        const entry = this.get(job.id, job.owner);
        stop(signal);
        if (!entry.doc) {
            const doc = await entry.read(signal);
            stop(signal);
            if (entry !== this.get(job.id, job.owner)) throw fail(expiredMaterial, 'EXPIRED');
            entry.doc = doc;
            delete entry.read;
        }
        entry.until = this.now() + 15 * MIN;
        const active = new Set(this.sources.values());
        const cached = [...active].filter(item => item.doc && item !== entry).sort((a, b) => a.until - b.until);
        if (cached.length >= 24) {
            const old = new Set(cached.slice(0, cached.length - 23));
            for (const [key, value] of this.sources) if (old.has(value)) this.sources.delete(key);
        }
        const localText = tableResult(entry.doc, job.spec.text);
        return localText ? { localText } : selectMaterial(entry.doc, { ...job.spec, previousAnswer });
    }
}
