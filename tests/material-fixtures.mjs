// 自包含的合成样本。无需真实群文件、Office、Python 或外部网络。
import { crc32, deflateRawSync } from 'node:zlib';

export function zip(parts) {
    const files = [], offsets = [];
    let at = 0;
    for (const [path, text] of Object.entries(parts)) {
        const raw = Buffer.from(text), name = Buffer.from(path);
        const data = deflateRawSync(raw), head = Buffer.alloc(30);
        head.writeUInt32LE(0x04034b50);
        head.writeUInt16LE(20, 4);
        head.writeUInt16LE(8, 8);
        head.writeUInt32LE(crc32(raw), 14);
        head.writeUInt32LE(data.length, 18);
        head.writeUInt32LE(raw.length, 22);
        head.writeUInt16LE(name.length, 26);
        const ref = Buffer.alloc(46);
        ref.writeUInt32LE(0x02014b50);
        ref.writeUInt16LE(20, 4);
        head.copy(ref, 6, 4);
        ref.writeUInt32LE(at, 42);
        files.push(head, name, data);
        offsets.push(ref, name);
        at += head.length + name.length + data.length;
    }
    const end = Buffer.alloc(22), dir = Buffer.concat(offsets);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(offsets.length / 2, 8);
    end.writeUInt16LE(offsets.length / 2, 10);
    end.writeUInt32LE(dir.length, 12);
    end.writeUInt32LE(at, 16);
    return Buffer.concat([...files, dir, end]);
}

export const word = (body = '<w:p><w:r><w:t>周末出游</w:t></w:r></w:p><w:p><w:r><w:t>集合</w:t></w:r><w:r><w:t>地点是西门。</w:t></w:r></w:p>') =>
    zip({ 'word/document.xml': '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' + body + '</w:body></w:document>' });

export const sheet = () => zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="报名" sheetId="1" r:id="rId5"/><sheet name="内部" sheetId="2" state="hidden" r:id="rId9"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId5" Target="/xl/worksheets/sheet3.xml"/><Relationship Id="rId9" Target="worksheets/sheet8.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>姓名</t></si><si><r><t>小</t></r><r><t>河</t></r></si></sst>',
    'xl/worksheets/sheet3.xml': '<worksheet><cols><col min="4" max="4" hidden="1"/></cols><sheetData>' +
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>份数</t></is></c></row>' +
        '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>SUM(Z1:Z3)</f><v>12</v></c><c r="D2"><v>隐藏列</v></c></row>' +
        '<row r="3" hidden="1"><c r="A3"><v>隐藏行</v></c></row><row r="5"><c r="A5" t="inlineStr"><is><t>小花</t></is></c><c r="B5"><v>9</v></c></row>' +
        '</sheetData></worksheet>',
    'xl/worksheets/sheet8.xml': '<worksheet><sheetData><row><c><v>隐藏表</v></c></row></sheetData></worksheet>'
});

export function pdf(pages = ['Gate C at 9:30', 'Deadline: Friday 18:00']) {
    const chinese = pages.some(text => /[^\x00-\x7f]/u.test(text));
    const objects = ['<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_, i) => (i * 2 + 4) + ' 0 R').join(' ') + '] >>',
        chinese ? '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 0 >> /DW 1000 >>] >>' :
            '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
    for (const text of pages) {
        const literal = chinese ? '<' + Buffer.from(text, 'utf16le').swap16().toString('hex') + '>' : '(' + text + ')';
        const data = text ? 'BT /F1 12 Tf 25 700 Td ' + literal + ' Tj ET\n' : '';
        objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + (objects.length + 2) + ' 0 R >>',
            '<< /Length ' + data.length + ' >>\nstream\n' + data + 'endstream');
    }
    let result = '%PDF-1.4\n';
    const positions = ['0000000000 65535 f '];
    for (const [i, object] of objects.entries()) {
        positions.push(String(result.length).padStart(10, '0') + ' 00000 n ');
        result += (i + 1) + ' 0 obj\n' + object + '\nendobj\n';
    }
    const n = positions.length;
    return Buffer.from(result + 'xref\n0 ' + n + '\n' + positions.join('\n') + '\ntrailer\n<< /Root 1 0 R /Size ' + n + ' >>\nstartxref\n' + result.length + '\n%%EOF\n');
}

export const file = (name = '测试材料.txt', url = 'https://download.qq.com/ftn/file?sign=NeverPutMeInAPrompt') => ({ type: 'file', name, url });
export const withFile = (text, ...files) => ({ message: [{ type: 'text', text }, ...files] });
export const quote = (part, fields = {}) => ({ reply_id: 'q-id', getReply: async () => ({
    self_id: 12345, user_id: 33333, group_id: 99999, message_id: 'q-id', message: [part], ...fields
}) });
export const row = (n, text, extra) => ({ group_id: 99999, self_id: 12345, user_id: 22222, message_id: 'row-' + n,
    time: 1798252500 + n, sender: { nickname: '小荷' }, message: [{ type: 'text', text }], ...extra });
