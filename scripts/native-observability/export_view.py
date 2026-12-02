"""Export a self-contained, per-thread swimlane inspector (no network requests)."""
import json,re,sys
from pathlib import Path
from observer import Inspector,native_threads,unique_native
BASE=Path(__file__).resolve().parent
source=Path(sys.argv[1]).resolve();target=Path(sys.argv[2]).resolve()
view=Inspector('~/.codex',[source],None).load(source)
events=[e for e in view['events'] if e.get('evidence') in ('hh-wire-input','native-protocol-record','hh-compiled-candidate')]
for group in native_threads(view).values():events.extend(unique_native(group))
view={'nativeThreads':view['nativeThreads'],'events':[{k:e[k] for k in ['kind','name','text','timestamp','threadId','turnId','evidence','chars','source','record','raw','diff','comparison','timestampSource'] if k in e} for e in events]}
view['nativeEvents']=[e for e in view['events'] if e.get('evidence') in ('native-record','native-header')]
page=(BASE/'index.html').read_text()
page=re.sub(r'<style>.*?</style>','',page,count=1,flags=re.S)
css=(BASE/'observer.css').read_text()+'\nheader .controls,header details,#nativeSessions,#openNative,#vendorView,#independentLink,#independentPanel{display:none!important}iframe{display:none}body{background:var(--background,#f6f7f9);color:var(--foreground,#222)}main{min-height:0}#timeline{display:none}'
page=page.replace('<link rel="stylesheet" href="/observer.css">','<style>'+css+'</style>')
page=re.sub(r'<iframe id="timeline".*?</iframe>','<div id="timeline"></div>',page)
page=page.replace("let data,selection,offset=0,auditMode=\"wire\"", "let data,selection,offset=0,auditMode=\"native\"")
page=page.replace("if(auditMode==='compiled' ?", "if(auditMode==='native' ? !['native-record','native-header'].includes(e.evidence) : auditMode==='compiled' ?")
start=page.index('const initial=new URLSearchParams')
page=page[:start]+'''updateTimeline=function(){drawRecentEvents();$('sessionHeading').textContent='当前查看 '+(data.nativeThreads?.find(t=>t.id===$('timelineThreads').value)?.label||'所选会话');for(const b of $('lanes').children)b.setAttribute('aria-selected',String(b.dataset.id===$('timelineThreads').value));$('timeline').hidden=true;$('audit').hidden=false;render()};$('timelineButton').onclick=()=>{auditMode='native';updateTimeline()};selection={};show('''+json.dumps(view,ensure_ascii=False,separators=(',',':')).replace('<','\\u003c')+''');$('sourceBadge').textContent='离线回归记录';$('status').textContent='离线回归证据 · 点击泳道，再切换原生历史 / 实际发送 / 编译候选。没有联网或实时读取。';</script></html>'''

target.write_text(page);print(str(target),len(page.encode()))
