import assert from 'node:assert/strict';
import test from 'node:test';
import { deferred, message, turn } from './plugin-harness.mjs';
import { setup, toolCalls } from './task-fixtures.mjs';

const one = 'https://docs.example.org/guide/719/';
const trk = one + '?trk=article-ssr-frontend-pulse_little-text-block';
const two = 'https://docs.example.org/guide/745/';
const alt = 'https://updates.example.org/second';
const results = (...urls) => ({ results: urls.map((url,i) => ({url, title:'发布说明 '+(i+1), summary:'发布日期和版本说明 '+(i+1)})) });
const search = q => ['web_search', {query:q}];
const fetch = source_id => ['web_fetch', {source_id}];
const fetchURL = url => ['web_fetch',{url}];

test('搜索返回的来源编号只读登记原页，保留跟踪参数，两个来源一起读，短编号按输入顺序绑定', async t => {
    const requests=[];
    const h=setup(t, { http:{post:async (_,body)=>{
        requests.push(body);
        return {data:body.query?results(trk+'#1',two+'#1'):{content:body.url===trk?'甲文档':'乙文档'}};
    }}, response:(p,n)=>{
        if(n===1)return toolCalls(search('发布日程'));
        if(n===2){
            const defs=p.tools.find(t=>t.function.name==='web_fetch').function.parameters.properties;
            assert.ok(defs.source_id);
            assert.doesNotMatch(p.messages[1].content,/article-ssr|trk=/);
            return toolCalls(fetch('S1'),fetch('S2'));
        }
        return message('甲[S1]、乙[S2]。');
    }});
    await h.cmd('调研 读两份发布日程原文');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'done');
    assert.equal(j.last.calls,3);
    assert.deepEqual(requests.slice(1),[{url:trk},{url:two}]);
    assert.ok(j.result.includes('[S1] 网页正文 '+trk));
    assert.ok(j.result.includes('[S2] 网页正文 '+two));
});

test('兼容模型丢弃跟踪参数，只回到唯一的已授权地址，不允许改域名、去业务参数或冲突编号', async t => {
    const account = one+'?page=2&utm_source=qq';
    for(const [urls,args,want] of [
        [[trk], {url:one},trk],
        [[account], {url:one+'?page=2'},account],
        [[account], {url:one},null],
        [[trk,one+'?trk=b'],{url:one},null],
        [[trk],{url:one+'?trk=evil'},null],
        [[trk,two],{url:two,source_id:'S1'},null],
        [[trk],{url:one,source_id:'S99'},null],
        [[trk],{url:one.replace('docs.','mirror.')},null],
        [[trk],{url:one.replace('https','http')},null],
        [[trk],{source_id:'S0'},null],
        [[trk],{source_id:'S1',url:'https://localhost/x'},null]
    ]) {
        const pages=[];
        const h=setup(t,{http:{post:async(_,b)=>{
            if(b.query)return {data:results(...urls)};
            pages.push(b.url);return {data:{content:'正文'}};
        }},response:(_,n)=>n===1?toolCalls(search('日期')):n===2?toolCalls(['web_fetch',args]):message('答复[S1]')});
        await h.cmd('调研 日期');
        await h.tick();
        assert.deepEqual(pages,want?[want]:[],JSON.stringify(args));
    }
});

test('首个来源 404 后可换读另一来源，模型重复选坏链接也不再下载或耗尽五轮', async t => {
    const pages=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        if(b.query)return {data:results(one,alt)};
        pages.push(b.url);
        if(b.url===one)throw Object.assign(Error(),{response:{status:404}});
        return {data:{content:'真实原文 12 月 20 日'}};
    }},response:p=>{
        const {material}=JSON.parse(p.messages[1].content);
        if(!material.length)return toolCalls(search('公告 发布日期'));
        if(material.some(m=>m.excerpt))return message('12 月 20 日发布[S2]。');
        return toolCalls(fetchURL(one));
    }});
    await h.cmd('调研 请读公告原文，核实发布日期');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.deepEqual(pages,[one,alt]);
    assert.equal(j.state,'done');
    assert.ok(j.last.calls<=4);
    assert.ok(j.result.includes('[S2] 网页正文 '+alt));
    assert.doesNotMatch(j.result,/仅取得|未核对/);
});

test('相同来源换搜索词仍算无进展，没有取得要求的正文时尽早失败，不编造结果', async t => {
    const pages=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        if(b.query)return {data:results(one)};
        pages.push(b.url);
        throw Object.assign(Error(),{response:{status:404}});
    }},response:(p,n)=>n===1?toolCalls(search('发布日程')):toolCalls(search('发布日程 第'+n+'次'),fetchURL(one))});
    await h.cmd('调研 阅读报告原文');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'failed');
    assert.equal(pages.length,1);
    assert.ok(j.last.calls<=3);
    assert.match(j.note,/原文|正文/);
});

test('只有搜索摘要时遇到重复检索提前收束，不能在最后一轮继续选工具', async t => {
    const h=setup(t,{http:{post:async()=>({data:results(one)})},response:(p,n)=>
        p.tools?toolCalls(search('重复检索'+n)):message('现有摘要中的信息[S1]')});
    await h.cmd('调研 对比当前的假期安排');
    await h.tick();
    assert.equal(h.tasks.get('T1').state,'done');
    assert.ok(h.calls.length<5);
    assert.match(h.tasks.get('T1').result,/仅取得搜索摘要/);
    assert.equal(h.calls.at(-1).tools,undefined);
});

test('两个独立页面并行读取，先完成的第二页立即落盘，重启只补缺页，序号按委托顺序', async t => {
    const first = deferred(), second = deferred(), requests = [];
    const h = setup(t, { http: { post: async (_, body, options) => {
        requests.push({ url: body.url, signal: options.signal });
        return requests.length === 1 ? first.promise : requests.length === 2 ? second.promise : { data: { content: '甲页新响应' } };
    } }, response: () => message('顺序为甲[S1]和乙[S2]。') });
    await h.cmd('调研 只从这两个网页核对日期 ' + one + ' ' + two);
    const work = h.tick();
    await turn();
    assert.deepEqual(requests.map(r => r.url), [one, two]);
    second.resolve({data: {content: '乙页先到'}});
    await turn();
    const checkpoint = h.saved().jobs[0].run;
    assert.equal(checkpoint.fetches, 2);
    assert.equal(checkpoint.material[0].excerpt, '乙页先到');
    assert.equal(checkpoint.sources[0].id, 'S2');
    const next = h.restart();
    await work;
    assert.ok(requests[0].signal.aborted);
    await next.tick();
    first.resolve({data:{content:'旧响应不可交付'}});
    await turn();
    assert.deepEqual(requests.map(r => r.url), [one, two, one]);
    const j = next.get('T1');
    assert.equal(j.state,'done');
    assert.equal(j.last.fetches,3);
    const rows = JSON.parse(h.calls[0].messages[1].content).material;
    assert.deepEqual(rows.map(m=>[m.id,m.excerpt]),[['S1','甲页新响应'],['S2','乙页先到']]);
    assert.ok(j.result.includes('[S1] 网页正文 '+one));
    assert.ok(j.result.includes('[S2] 网页正文 '+two));
    assert.equal(h.out.length,1);
    assert.doesNotMatch(JSON.stringify([h.saved(),h.out,h.calls]),/旧响应不可交付/);
});

test('并行读网页时取消同时中断两个请求，不触发模型或迟到投递', async t => {
    const gate=deferred(), signals=[];
    const h=setup(t,{http:{post:async(_,b,{signal})=>{ signals.push(signal); return gate.promise; }}});
    await h.cmd('调研 只从这两个网页核对日期 '+one+' '+two);
    const work=h.tick();
    await turn();
    assert.equal(signals.length,2);
    await h.cmd('取消 T1');
    await work;
    assert.ok(signals.every(signal=>signal.aborted));
    gate.resolve({data:{content:'迟到的内容'}});
    await turn();
    assert.equal(h.out.length,0);
    assert.equal(h.calls.length,0);
    assert.equal(h.saved().jobs[0].state,'cancelled');
    assert.doesNotMatch(JSON.stringify(h.saved()),/迟到的内容/);
});

test('同一轮重复选择同一网页只发一次 HTTP，不能由同轮搜索猜测新编号', async t=>{
    const urls=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        if(b.query)return {data:results(b.query==='首次'?one:two)};
        urls.push(b.url); return {data:{content:'已读'}};
    }},response:(_,n)=>n===1?toolCalls(search('首次')):n===2?
        toolCalls(fetch('S1'),fetchURL(one),search('另一次'),fetch('S2')):message('结果[S1]')});
    await h.cmd('调研 查一下日期');
    await h.tick();
    assert.deepEqual(urls,[one]);
    assert.equal(h.tasks.get('T1').last.fetches,1);
});

test('自主选择的慢页直接换源，进度和日志标识失败及换源，不泄露网址', async t=>{
    const urls=[], logs=[];
    const h=setup(t,{http:{post:async(_,b,opt)=>{
        if(b.query)return {data:results(one,alt)};
        urls.push([b.url,opt.timeout]);
        if(b.url===one)throw Object.assign(Error(),{code:'ECONNABORTED'});
        return {data:{content:'新公告'}};
    }},response:(_,n)=>n===1?toolCalls(search('公告')):n===2?toolCalls(fetch('S1')):message('已查到[S2]')});
    h.tasks.logger.info = line => logs.push(line);
    await h.cmd('调研 请读公告原文');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'done');
    assert.deepEqual(urls,[[one,8000],[alt,8000]]);
    assert.equal(j.last.webFailures,1);
    assert.equal(j.last.switched,true);
    assert.equal(j.last.retries,undefined);
    await h.cmd('进度 T1');
    assert.match(JSON.stringify(h.replies),/已尝试备用来源/);
    assert.match(JSON.stringify(logs),/网页失败=1 重试=0 换源=1/);
    assert.ok(!JSON.stringify(logs).includes(one));
});

test('同页的多个跟踪链接不算两份原文，业务参数不同的页面仍可独立核对', async t=>{
    for(const [url,expected] of [[one+'?utm_source=site',1],[one+'?page=2',2]]){
        const reads=[];
        const h=setup(t,{http:{post:async(_,b)=>{
            if(b.query)return {data:results(trk,url)};
            reads.push(b.url);return {data:{content:'正文片段'+reads.length}};
        }},response:(_,n)=>n===1?toolCalls(search('甲乙两个版本')):n===2?toolCalls(fetch('S1'),fetch('S2')):
            message('阅读结果[S1]')});
        await h.cmd('调研 搜索并读两份原文，核对日期。');
        await h.tick();
        const j=h.tasks.get('T1');
        assert.equal(j.state,'done');
        assert.equal(reads.length,expected);
        if(expected===1)assert.match(j.result,/只读到一份/);
        else assert.doesNotMatch(j.result,/只读到一份/);
    }
});

test('搜索标记文档类型，两个主题取到两份正文后直接交付，不重复摘要和未读网址',async t=>{
    const pdf='https://docs.example.org/old.pdf?utm_source=ads';
    const h=setup(t,{http:{post:async(_,b)=>({data:b.query?results(one,pdf,two):{content:'公告正文'}})},
        response:(_,n)=>n===1?toolCalls(search('日期')):n===2?toolCalls(fetch('S1'),fetch('S3')):message('已核实[S1][S3]')});
    await h.cmd('调研 分别搜索并读两份原文，核对时间。');
    await h.tick();
    assert.equal(JSON.parse(h.calls[1].messages[1].content).material[0].results[1].file,'pdf');
    const final=h.calls.at(-1);
    assert.deepEqual(final.tools.map(t=>t.function.name),['web_search','ask_owner']);
    assert.ok(!final.messages[1].content.includes('utm_source'));
    assert.deepEqual(JSON.parse(final.messages[1].content).material.map(m=>m.id),['S1','S3']);
});

test('模拟4个超长页面，已舍弃的原文不挤占后续页面预算',async t=>{
    const urls=[1,2,3,4].map(n=>one+'?part='+n);
    const h=setup(t,{http:{post:async(_,b)=>({data:{content:b.url+'内文'.repeat(18000)}})},
        response:(_,n)=>n===1?toolCalls(fetchURL(urls[2]),fetchURL(urls[3])):message('读到四篇[S1][S2][S3][S4]')});
    await h.cmd('调研 只从这四个网页比对 '+urls.join(' '));
    await h.tick();
    const rows=JSON.parse(h.calls.at(-1).messages[1].content).material;
    assert.equal(rows.length,4);
    assert.ok(rows.every(m=>m.excerpt.length>3200&&m.partial));
    assert.ok(JSON.stringify(rows).length<=16000);
    assert.equal(h.tasks.get('T1').last.fetches,4);
});

test('静态调研按编号读取搜索返回的正文，未选正文不进模型或任务文件，PDF不需要再次下载',async t=>{
    const raw='https://docs.example.org/report.pdf?trk=abc';
    const secret='未选的正文应仅暂存在执行器本轮内存';
    const calls=[], unselected='非本人要求的网页内容'.repeat(50)+secret;
    const h=setup(t,{http:{post:async(_,b)=>{
        calls.push(b);
        if(!b.query)throw Object.assign(Error(),{response:{status:404}});
        return {data:{results:[
            {url:raw,title:'探测任务报告',summary:'第一则检索摘要',content:'着陆时间和地点的报告'.repeat(650)},
            {url:alt,title:'待选项',content:secret+unselected}
        ]}};
    }},response:(_,n)=>n===1?toolCalls(search('探测器 任务报告')):n===2?toolCalls(fetch('S1')):message('结论见报告[S1]。')});
    await h.cmd('调研 请阅读报告页面，核对探测器的着陆时间和地点');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'done');
    assert.equal(calls.length,1);
    assert.equal(calls[0].need_content,true);
    assert.equal(j.last.indexReads,1);
    assert.equal(j.last.fetches,1);
    assert.equal(j.last.webFailures,undefined);
    assert.ok(j.result.includes('[S1] 搜索收录 PDF 正文节选 '+raw));
    assert.match(j.result,/未直接打开所要求的网页/);
    const pick=JSON.parse(h.calls[1].messages[1].content);
    assert.equal(pick.material[0].results[0].can_read,true);
    assert.doesNotMatch(JSON.stringify(pick),/着陆时间和地点的报告/);
    const excerpt=JSON.parse(h.calls[2].messages[1].content).material.find(m=>m.id==='S1');
    assert.equal(excerpt.indexed,true);
    assert.equal(excerpt.excerpt.length,4200);
    assert.equal(excerpt.partial,true);
    assert.ok(!JSON.stringify([h.calls,h.saved(),h.logs]).includes(secret));
    await h.cmd('进度 T1');
    assert.match(JSON.stringify(h.replies.at(-1)),/1 次复用搜索正文/);
});

test('只有摘要、占位文字或无正文时照常读页，不能把摘要标成已读正文',async t=>{
    const summary='摘要也很长，不能当作正文'.repeat(16);
    for(const content of [undefined,'',summary,'请稍后再试','\u0000 \n']){
        const calls=[];
        const h=setup(t,{http:{post:async(_,b)=>{
            calls.push(b);
            if(b.query)return {data:{results:[{url:one,title:'公开资料',summary,content}]}};
            return {data:{content:'来自实时读取的原文'}};
        }},response:(_,n)=>n===1?toolCalls(search('文献资料')):n===2?toolCalls(fetch('S1')):message('结论[S1]')});
        await h.cmd('调研 阅读文献原文');
        await h.tick();
        assert.equal(calls.length,2);
        assert.deepEqual(calls[1],{url:one});
        assert.equal(h.tasks.get('T1').last.indexReads,undefined);
        assert.match(h.tasks.get('T1').result,/网页正文/);
        assert.match(h.calls[2].messages[1].content,/来自实时读取的原文/);
    }
});

test('实时、周期和明确要求直读的场景不能复用搜索正文，同一地址不会跨任务缓存',async t=>{
    const calls=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        calls.push(b);
        return {data:b.query?{results:[{url:one,summary:'摘要',content:'搜索文档旧版本'.repeat(18)}]}:{content:'实际取到新版本'}};
    }},response:p=>{
        const m=JSON.parse(p.messages[1].content).material;
        if(!m.length)return toolCalls(search('文献版本'));
        if(!m.some(row=>row.excerpt))return toolCalls(fetch('S1'));
        return message('核对结果[S1]');
    }});
    for(const text of ['查历史版本','查最新版本','直接访问官网原文','查报名时间','不要用缓存','获取当前库存']){
        await h.cmd('调研 '+text);
        await h.tick();
    }
    assert.deepEqual(calls.filter(b=>b.query).map(b=>b.need_content),[true,false,false,false,false,false]);
    assert.equal(calls.filter(b=>b.url).length,5);
    await h.cmd('每天 10:01 简报 版本审查');
    await h.tick(60000);
    assert.equal(calls.filter(b=>b.query).length,7);
    assert.equal(calls.filter(b=>b.query).at(-1).need_content,false);
    assert.equal(calls.filter(b=>b.url).length,6);
    assert.match(h.calls.at(-1).messages[1].content,/实际取到新版本/);
});

test('网页工具返回了正文也不能跳过选取和阅读，声称已读但未选择时仍报告失败',async t=>{
    const h=setup(t,{http:{post:async()=>({data:{results:[{url:one,summary:'摘要',content:'仅暂存的网页内容'.repeat(24)}]}})},
        response:(_,n)=>n===1?toolCalls(search('文献资料')):message('我已经看完原文。')});
    await h.cmd('调研 请读文献原文后回答');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'failed');
    assert.equal(j.last.fetches,0);
    assert.match(j.note,/未读到/);
    assert.doesNotMatch(JSON.stringify([h.calls,h.replies]),/仅暂存的网页内容/);
});

test('工具只列未读编号，两个主题都有原文后仍能用剩余两步核查预告与实际结果',async t=>{
    const after='https://docs.example.org/results/';
    const pages=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        if(b.query)return {data:b.query==='甲'?results(one,alt):b.query==='乙'?results(two):results(after)};
        pages.push(b.url);
        return {data:{content:b.url===two?'预计周四完成':b.url===after?'已于周五完成':'周一开始'}};
    }},response:(_,n)=>[
        toolCalls(search('甲'),search('乙')),toolCalls(fetch('S1'),fetch('S3')),
        toolCalls(search('乙 完成通报')),toolCalls(fetch('S4')),message('甲周一开始[S1]，乙周五完成[S4]。')
    ][n-1]});
    await h.cmd('调研 查阅两个项目的原文，核对实际日期');
    await h.tick();
    const j=h.tasks.get('T1');
    assert.equal(j.state,'done');
    const accepted=p=>p.tools.find(t=>t.function.name==='web_fetch')?.function.parameters.properties.source_id.enum;
    assert.deepEqual(accepted(h.calls[1]),['S1','S2','S3']);
    assert.equal(accepted(h.calls[2]),undefined);
    assert.deepEqual(JSON.parse(h.calls[2].messages[1].content).material.map(m=>m.id),['S1','S3']);
    assert.equal(h.calls[2].tools[0].function.name,'web_search');
    assert.deepEqual(accepted(h.calls[3]),['S2','S4']);
    assert.equal(h.calls[4].tools,undefined);
    assert.equal(j.last.fetches+j.last.searches,6);
    assert.deepEqual(pages,[one,two,after]);
    assert.match(j.result,/周五完成/);
});

test('已选搜索正文可在重启后继续用于交付，下载名中的 PDF 标识仍保留',async t=>{
    const gate=deferred(),url='https://docs.example.org/download?fname=record.PDF';
    const requests=[];
    const h=setup(t,{http:{post:async(_,b)=>{
        requests.push(b);
        return {data:{results:[{url,summary:'摘要',content:'历史资料完整段落'.repeat(50)}]}};
    }},response:(_,n)=>n===1?toolCalls(search('历史报告')):n===2?toolCalls(fetch('S1')):n===3?gate.promise:message('结果[S1]')});
    await h.cmd('调研 请读历史网页，给结论');
    const running=h.tick();
    await turn();
    const checkpoint=h.saved().jobs[0].run;
    assert.equal(checkpoint.indexReads,1);
    assert.equal(checkpoint.material[0].indexed,true);
    const next=h.restart();
    await running;
    await next.tick();
    gate.resolve(message('迟到的结果'));
    await turn();
    assert.equal(requests.length,1);
    assert.match(h.calls.at(-1).messages[1].content,/历史资料完整段落/);
    const j=next.get('T1');
    assert.equal(j.last.indexReads,1);
    assert.match(j.result,/搜索收录 PDF 正文节选/);
    assert.match(j.result,/未直接打开/);
    assert.equal(h.out.length,1);
});
