// 文件只在受限工作线程中解码。输入来自已核验的当前会话，不接受路径或下载地址。
import { Worker, parentPort, workerData, isMainThread } from 'node:worker_threads';

export const MAX_FILE = 8 * 1024 * 1024;
const MAX_TEXT = 240000, MAX_BLOCKS = 12000, MAX_XML = 16 * 1024 * 1024;
const formats = new Set(['txt', 'md', 'csv', 'tsv', 'log', 'json', 'pdf', 'docx', 'xlsx']);
const errors = {
    FORMAT: '支持 TXT、MD、CSV、TSV、LOG、JSON、文字版 PDF、DOCX 和 XLSX，请一次发一个文件。',
    SIZE: '文件为空或超过 8 MB，请拆分后再发。',
    LIMIT: '文件解压后过大或结构过于复杂，请拆成几个小文件。',
    DAMAGED: '文件内容与格式不符、已损坏或无法解码，请另存为标准格式后重发。',
    EMPTY: '没有读到可用文字。扫描件请发关键页截图，表格请确认可见单元格里有内容。',
    PASSWORD: '这个文件有密码保护，请先自行解密并确认可以在这里分享。',
    DEPENDENCY: '当前环境缺少文档解析依赖，请让主人安装，或先另存为 TXT / CSV。',
    TIMEOUT: '文件解析超时，请只发需要处理的部分。',
    CANCELLED: '文件任务已停止。'
};
function problem(code) { return Object.assign(new Error(errors[code]), { code }); }
export function documentType(name) {
    const ext = /\.([a-z0-9]+)$/iu.exec(String(name || '').trim())?.[1]?.toLowerCase();
    if (!formats.has(ext)) throw problem('FORMAT');
    return ext;
}

export function readDocument(bytes, format, signal, timeout = 15000) {
    if (!formats.has(format)) throw problem('FORMAT');
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_FILE) throw problem('SIZE');
    if (signal?.aborted) throw problem('CANCELLED');
    const data = Uint8Array.from(bytes);
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./guagua-documents.mjs', import.meta.url), {
            workerData: { task: 'guagua-document-v1', data, format }, transferList: [data.buffer],
            execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 144, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
            env: {}, stdout: true, stderr: true
        });
        // 丢弃第三方库的诊断信息，错误消息可能带文件内容。
        worker.stdout.resume();
        worker.stderr.resume();
        let settled = false;
        const finish = (code, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', cancel);
            void worker.terminate().catch(() => {});
            if (result) resolve(result);
            else reject(problem(Object.hasOwn(errors, code) ? code : 'DAMAGED'));
        };
        const cancel = () => finish('CANCELLED');
        const timer = setTimeout(() => finish('TIMEOUT'), timeout);
        signal?.addEventListener('abort', cancel, { once: true });
        worker.once('message', ({ code, result }) => finish(code, result));
        worker.once('error', err => finish(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'LIMIT' : 'DAMAGED'));
        worker.once('exit', () => finish('DAMAGED'));
    });
}

function collector(format) {
    let used = 0;
    const doc = { format, blocks: [], partial: false };
    return {
        doc,
        get full() { return used >= MAX_TEXT || doc.blocks.length >= MAX_BLOCKS; },
        add(label, value, number, header = false) {
            const raw = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ')
                .replace(/\s+/gu, ' ').trim();
            if (!raw) return;
            const text = raw.slice(0, MAX_TEXT - used);
            if (this.full || raw.length !== text.length) doc.partial = true;
            if (!this.full) {
                used += text.length;
                doc.blocks.push({ label, text, number, ...(header ? { header } : {}) });
            }
        }
    };
}
function decode(data, xml = false) {
    const bom = (data[0] === 255 && data[1] === 254) ? 'utf-16le' : (data[0] === 254 && data[1] === 255) ? 'utf-16be' : 'utf-8';
    let value;
    try { value = new TextDecoder(bom, { fatal: true }).decode(data); }
    catch {
        if (xml || bom !== 'utf-8') throw problem('DAMAGED');
        value = new TextDecoder('gb18030', { fatal: true }).decode(data);
    }
    if (/[\x00-\x08\x0e-\x1a\x1c-\x1f]/u.test(value)) throw problem('DAMAGED');
    return value;
}
// 表格只存每列的小计。采用十进制整数对齐小数位，避免把名单转给模型计数。
function counter(title) {
    const summary = { title, rows: 0, columns: [], cached: false };
    const byKey = new Map();
    let initialized = false;
    function add(entries) {
        if (!entries.length) return;
        if (!initialized) {
            if (entries.length > 512) { summary.unavailable = true; return; }
            initialized = true;
            for (const [key, name] of entries) {
                if (!key || byKey.has(key)) { summary.unavailable = true; continue; }
                const col = { key, name: name.trim().slice(0, 80), sum: 0n, scale: 0, numbers: 0, filled: 0 };
                byKey.set(key, col);
                summary.columns.push(col);
            }
            return;
        }
        summary.rows++;
        for (const [key, value] of entries) {
            const c = byKey.get(key);
            if (!c || !value.trim()) continue;
            c.filled++;
            const match = /^([+-]?\d{1,24})(?:\.(\d{1,12}))?$/u.exec(value.trim());
            if (!match) continue;
            const decimal = match[2] || '';
            const places = Math.max(decimal.length, c.scale);
            c.sum = c.sum * 10n ** BigInt(places - c.scale) + BigInt(match[1] + decimal) * 10n ** BigInt(places - decimal.length);
            c.scale = places;
            c.numbers++;
        }
    }
    return { summary, add };
}
function letter(n) {
    let key = '';
    while (n) { key = String.fromCharCode(65 + (n - 1) % 26) + key; n = Math.floor((n - 1) / 26); }
    return key;
}
function delimited(value, delimiter) {
    const table = counter('');
    let inQuotes = false, closed = false, field = '', row = [], index = 0;
    for (let i = 0; i <= value.length; i++) {
        const c = value[i] ?? '\n';
        if (inQuotes) {
            if (c !== '"') field += c;
            else if (value[i + 1] === '"') { field += '"'; i++; }
            else { closed = true; inQuotes = false; }
        } else if (c === delimiter || c === '\r' || c === '\n') {
            if (field.trim()) row.push([letter(index + 1), field]);
            index++;
            field = '';
            closed = false;
            if (c !== delimiter) {
                if (c === '\r' && value[i + 1] === '\n') i++;
                table.add(row);
                row = [];
                index = 0;
            }
        } else if (c === '"' && field === '' && !closed) inQuotes = true;
        else if (closed || c === '"') return { unavailable: true };
        else field += c;
    }
    return inQuotes ? { unavailable: true } : table.summary;
}
function textFile(data, out) {
    const value = decode(data);
    if (/^(?:%PDF-|PK\x03\x04|\x7fELF)/u.test(value)) throw problem('DAMAGED');
    let number = 0;
    for (const match of value.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)) {
        if (!match[0]) continue;
        if (out.full) { out.doc.partial = true; break; }
        number++;
        const tsv = out.doc.format === 'tsv';
        out.add('行' + number, tsv ? match[0].replaceAll('\t', ' | ') : match[0], number,
            !out.doc.blocks.length && (tsv || out.doc.format === 'csv'));
    }
    if (['csv', 'tsv'].includes(out.doc.format) && !out.doc.partial && value.length <= MAX_TEXT + MAX_BLOCKS * 2) {
        out.doc.tables = [delimited(value, out.doc.format === 'csv' ? ',' : '\t')];
    }
}

async function pdfFile(data, out) {
    if (!Buffer.from(data.buffer, 0, Math.min(1024, data.length)).includes('%PDF-')) throw problem('DAMAGED');
    // Node 20 没有全局 Iterator。unpdf 初始化时要在共享的迭代器原型上检测 join。
    // 只在这次 PDF 的独立工作线程内提供该原型，不修改云崽进程。
    if (!globalThis.Iterator) {
        globalThis.Iterator = { prototype: Object.getPrototypeOf(Object.getPrototypeOf([].values())) };
    }
    const { getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(data, {
        isEvalSupported: false, useWorkerFetch: false, useSystemFonts: false, disableFontFace: true,
        disableAutoFetch: true, disableStream: true, verbosity: 0, enableXfa: false, maxImageSize: 0
    });
    try {
        out.doc.pages = pdf.numPages;
        for (let i = 1; i <= pdf.numPages; i++) {
            if (out.full || i > 180) { out.doc.partial = true; break; }
            const page = await pdf.getPage(i);
            const { items } = await page.getTextContent();
            const text = items.map(x => (x.str || '') + (x.hasEOL ? ' ' : '')).join('');
            if (text.trim()) out.add('页' + i, text, i);
            else out.doc.partial = true;
            page.cleanup();
        }
    } finally {
        if (pdf.loadingTask?.destroy) await pdf.loadingTask.destroy();
        else await pdf.destroy?.();
    }
}

// 仅解压需要的 XML 到内存，拒绝加密包、重复目录项、异常膨胀以及 DTD。
async function parts(data, format) {
    const { default: zip } = await import('yauzl');
    const allowed = format === 'docx' ? /^word\/document\.xml$/u :
        /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/u;
    return new Promise((resolve, reject) => {
        zip.fromBuffer(Buffer.from(data.buffer), { lazyEntries: true, validateEntrySizes: true, strictFileNames: true }, (err, reader) => {
            if (err) return reject(problem('DAMAGED'));
            const files = new Map();
            let bytes = 0, declared = 0;
            const fail = code => { reader.close(); reject(problem(code)); };
            if (reader.entryCount > 2048) return fail('LIMIT');
            reader.on('error', () => fail('DAMAGED'));
            reader.on('end', () => { reader.close(); resolve(files); });
            reader.on('entry', entry => {
                const key = entry.fileName;
                if (!allowed.test(key)) return reader.readEntry();
                if (entry.isEncrypted()) return fail('PASSWORD');
                if (files.has(key)) return fail('DAMAGED');
                declared += entry.uncompressedSize;
                if (declared > MAX_XML || files.size >= 80) return fail('LIMIT');
                reader.openReadStream(entry, (err, stream) => {
                    if (err) return fail('DAMAGED');
                    const chunks = [];
                    stream.on('error', () => fail('DAMAGED'));
                    stream.on('data', chunk => {
                        bytes += chunk.length;
                        if (bytes > MAX_XML) { stream.destroy(); return fail('LIMIT'); }
                        chunks.push(chunk);
                    });
                    stream.on('end', () => {
                        files.set(key, Buffer.concat(chunks));
                        reader.readEntry();
                    });
                });
            });
            reader.readEntry();
        });
    });
}
async function officeFile(data, out) {
    const files = await parts(data, out.doc.format);
    const { SaxesParser } = await import('saxes');
    let nodes = 0;
    const xml = (name, open, close, text) => {
        const bytes = files.get(name);
        if (!bytes) throw problem('DAMAGED');
        const parser = new SaxesParser();
        parser.on('doctype', () => { throw problem('DAMAGED'); });
        parser.on('opentag', tag => {
            if (++nodes > 550000 || parser.tags.length > 100) throw problem('LIMIT');
            open?.(tag.name.split(':').pop(), tag.attributes);
        });
        parser.on('closetag', tag => close?.(tag.name.split(':').pop()));
        if (text) { parser.on('text', text); parser.on('cdata', text); }
        parser.write(decode(bytes, true)).close();
    };
    if (out.doc.format === 'docx') {
        let paragraph = '', number = 0, reading = false, deleted = 0, hidden = false;
        xml('word/document.xml', (tag, attr) => {
            if (tag === 'del') deleted++;
            if (tag === 'r') hidden = false;
            if ((tag === 'vanish' || tag === 'webHidden') && !/^(?:0|false|off)$/iu.test(attr['w:val'])) hidden = true;
            if (tag === 't') reading = true;
            if (tag === 'br' || tag === 'tab') paragraph += ' ';
        }, tag => {
            if (tag === 'del') deleted--;
            if (tag === 't') reading = false;
            if (tag === 'p') {
                out.add('段' + (++number), paragraph, number);
                paragraph = '';
            }
        }, value => { if (reading && !deleted && !hidden) paragraph += value; });
        return;
    }
    const strings = [], names = [], rels = new Map();
    let reading = false, str = '';
    if (files.has('xl/sharedStrings.xml')) xml('xl/sharedStrings.xml', tag => {
        if (tag === 't') reading = true;
    }, tag => {
        if (tag === 't') reading = false;
        if (tag === 'si') { strings.push(str); str = ''; }
    }, value => { if (reading) str += value; });
    xml('xl/_rels/workbook.xml.rels', (tag, attr) => {
        if (tag === 'Relationship' && attr.TargetMode !== 'External' && /^(?:\/?xl\/)?worksheets\/sheet\d+\.xml$/u.test(attr.Target)) {
            rels.set(attr.Id, 'xl/' + attr.Target.replace(/^\/?xl\//u, ''));
        }
    });
    xml('xl/workbook.xml', (tag, attr) => {
        if (tag !== 'sheet') return;
        const path = rels.get(attr['r:id']);
        if (!path || (attr.state && attr.state !== 'visible')) { out.doc.partial = true; return; }
        names.push({ path, title: String(attr.name || '表' + (names.length + 1)).slice(0, 32) });
    });
    out.doc.tables = [];
    for (const { path, title } of names) {
        if (out.full) { out.doc.partial = true; break; }
        let row = 0, header = true, cells = [], cell, hidden = false, size = 0;
        const table = counter(title);
        out.doc.tables.push(table.summary);
        let entries = [];
        const hiddenColumns = new Set();
        xml(path, (tag, attr) => {
            if (tag === 'col' && /^(1|true)$/u.test(attr.hidden)) {
                const lo = +attr.min, hi = +attr.max;
                if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 1 || hi < lo || hi > 16384 || (nodes += hi - lo + 1) > 550000) throw problem('LIMIT');
                for (let i = lo; i <= hi; i++) hiddenColumns.add(i);
                out.doc.partial = true;
            }
            if (tag === 'row') {
                row = Number(attr.r) || row + 1;
                hidden = /^(1|true)$/u.test(attr.hidden);
                if (hidden) out.doc.partial = true;
                cells = []; entries = []; size = 0;
            }
            if (tag === 'c') {
                const col = /^([A-Z]{1,3})\d+$/u.exec(attr.r)?.[1] || '';
                cell = { col, type: attr.t, value: '', formula: false };
            }
            if (tag === 'f' && cell) cell.formula = true;
            if (tag === 'v' || tag === 't') reading = true;
        }, tag => {
            if (tag === 'v' || tag === 't') reading = false;
            if (tag === 'c' && cell) {
                const { col, type, value, formula } = cell;
                cell = null;
                if (hidden || out.full || size >= MAX_TEXT) { out.doc.partial = true; return; }
                if (hiddenColumns.size && (!col || hiddenColumns.has([...col].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0)))) return;
                if (formula) table.summary.cached = true;
                if (formula && !value) { out.doc.partial = true; table.summary.unavailable = true; return; }
                const v = type === 's' ? strings[Number(value)] : type === 'b' ? (value === '1' ? 'TRUE' : 'FALSE') : value;
                if (v?.trim()) {
                    size += v.length;
                    cells.push((col ? col + '=' : '') + v);
                    entries.push([col, v]);
                }
            }
            if (tag === 'row' && cells.length) {
                out.add(title + '·行' + row, cells.join(' | '), row, header);
                table.add(entries);
                header = false;
            }
        }, value => { if (reading && cell) cell.value += value; });
        if (out.full) delete out.doc.tables;
    }
}

if (!isMainThread && workerData?.task === 'guagua-document-v1') {
    try {
        const { data, format } = workerData;
        const out = collector(format);
        if (format === 'pdf') await pdfFile(data, out);
        else if (format === 'docx' || format === 'xlsx') await officeFile(data, out);
        else textFile(data, out);
        if (!out.doc.blocks.length) throw problem('EMPTY');
        for (const table of out.doc.tables || []) for (const column of table.columns || []) column.sum = String(column.sum);
        parentPort.postMessage({ result: out.doc });
    } catch (err) {
        const code = err?.code === 'ERR_MODULE_NOT_FOUND' ? 'DEPENDENCY' :
            err?.name === 'PasswordException' ? 'PASSWORD' : err?.code;
        parentPort.postMessage({ code: Object.hasOwn(errors, code) ? code : 'DAMAGED' });
    }
}
