export const PAGE = String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PATCHWORK</title>
<style>
:root{color-scheme:light dark;--bg:#f5f5f7;--panel:#fff;--ink:#1d1d1f;--mute:#6e6e73;--line:#e5e5ea;--soft:#f2f2f7;--accent:#0071e3;
--low:#30a46c;--med:#e5a100;--high:#f2711c;--crit:#e5484d;--shadow:0 1px 2px rgba(0,0,0,.04),0 8px 24px rgba(0,0,0,.05);
--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;--sans:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",system-ui,sans-serif}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){--bg:#000;--panel:#1c1c1e;--ink:#f5f5f7;--mute:#98989d;--line:#2c2c2e;--soft:#262628;--accent:#2997ff;--shadow:0 0 0 1px rgba(255,255,255,.04)}}
:root[data-theme=dark]{--bg:#000;--panel:#1c1c1e;--ink:#f5f5f7;--mute:#98989d;--line:#2c2c2e;--soft:#262628;--accent:#2997ff;--shadow:0 0 0 1px rgba(255,255,255,.04)}
*{box-sizing:border-box}html{-webkit-font-smoothing:antialiased}
body{margin:0;font:14px/1.5 var(--sans);background:var(--bg);color:var(--ink);letter-spacing:-.006em}
.app{display:grid;grid-template-columns:272px minmax(0,1fr);min-height:100vh}
aside{position:sticky;top:0;height:100vh;overflow:auto;padding:24px 18px;border-right:1px solid var(--line);background:color-mix(in srgb,var(--panel) 70%,transparent);backdrop-filter:saturate(180%) blur(20px)}
.brand{font-weight:650;letter-spacing:.14em;font-size:12px;margin-bottom:22px}.brand i{display:inline-block;width:9px;height:9px;border-radius:3px;background:var(--accent);margin-right:8px}
label{display:block;font-size:11px;font-weight:600;color:var(--mute);text-transform:uppercase;letter-spacing:.06em;margin:12px 0 5px}
input{width:100%;font:13px var(--mono);padding:8px 10px;border:1px solid var(--line);border-radius:9px;background:var(--panel);color:var(--ink);outline:none;transition:border-color .15s,box-shadow .15s}
input:focus{border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 25%,transparent)}
button{font:600 13px var(--sans);width:100%;margin-top:14px;padding:9px;border:0;border-radius:10px;background:var(--accent);color:#fff;cursor:pointer;transition:filter .15s,transform .05s}
button:hover{filter:brightness(1.08)}button:active{transform:scale(.99)}
.nav a{display:block;padding:7px 10px;margin:2px -10px;border-radius:8px;color:var(--ink);cursor:pointer;text-decoration:none}.nav a:hover{background:var(--soft)}
h6{margin:26px 0 8px;font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.06em}
.h{padding:9px 10px;margin:2px -10px;border-radius:8px;cursor:pointer}.h:hover{background:var(--soft)}.h b{font:12px var(--mono);font-weight:500}.h small{display:flex;gap:8px;align-items:center;color:var(--mute);font-size:12px}
.dot{width:8px;height:8px;border-radius:50%;display:inline-block}
main{padding:36px clamp(18px,4vw,56px) 80px;max-width:1180px;width:100%}
h1{font-size:30px;line-height:1.15;letter-spacing:-.03em;margin:0 0 4px;font-weight:700}h2{font-size:19px;letter-spacing:-.02em;margin:0 0 14px;font-weight:650}
.sub{color:var(--mute);margin:0 0 28px;font-family:var(--mono);font-size:12px}
.card{background:var(--panel);border-radius:18px;box-shadow:var(--shadow);padding:24px;margin-bottom:20px;border:1px solid var(--line)}
.hero{display:grid;grid-template-columns:200px 1fr;gap:32px;align-items:center}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:12px;margin-top:4px}
.stat{background:var(--soft);border-radius:12px;padding:12px 14px}.stat b{display:block;font-size:22px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}.stat span{color:var(--mute);font-size:12px}
.gauge text{font-family:var(--sans)}
.factor{display:grid;grid-template-columns:170px 1fr 56px;gap:14px;align-items:center;padding:10px 0;border-top:1px solid var(--line)}.factor:first-child{border-top:0}
.factor .n{font-weight:550}.factor .d{grid-column:1/-1;color:var(--mute);font-size:12.5px;margin-top:-4px}
.bar{height:8px;border-radius:99px;background:var(--soft);overflow:hidden}.bar i{display:block;height:100%;border-radius:99px;transition:width .5s cubic-bezier(.2,.8,.2,1)}
.pts{text-align:right;font-variant-numeric:tabular-nums;color:var(--mute)}.pts b{color:var(--ink)}
.note{color:var(--mute);font-size:12.5px;margin:14px 0 0}
.tabs{display:inline-flex;gap:2px;background:var(--soft);padding:3px;border-radius:11px;margin-bottom:20px;flex-wrap:wrap}
.tabs a{padding:6px 14px;border-radius:8px;cursor:pointer;color:var(--mute);font-weight:550;font-size:13px}.tabs a.on{background:var(--panel);color:var(--ink);box-shadow:0 1px 3px rgba(0,0,0,.12)}
.tabs em{font-style:normal;color:var(--mute);margin-left:5px;font-weight:400}
table{width:100%;border-collapse:collapse;font-size:13px}th{text-align:left;font-size:11px;color:var(--mute);text-transform:uppercase;letter-spacing:.05em;font-weight:600;padding:0 12px 8px 0}
td{padding:9px 12px 9px 0;border-top:1px solid var(--line);vertical-align:top}
a[data-src],a[data-graph]{color:var(--accent);cursor:pointer;font:12.5px var(--mono);word-break:break-all}a[data-src]:hover,a[data-graph]:hover{text-decoration:underline}
.pill{display:inline-block;padding:1px 9px;border-radius:99px;font-size:11.5px;font-weight:600;background:var(--soft);color:var(--mute);white-space:nowrap}
.pill.critical{background:color-mix(in srgb,var(--crit) 16%,transparent);color:var(--crit)}.pill.high{background:color-mix(in srgb,var(--high) 16%,transparent);color:var(--high)}
.pill.medium{background:color-mix(in srgb,var(--med) 20%,transparent);color:#a87400}.pill.low,.pill.CONFIRMED{background:color-mix(in srgb,var(--low) 16%,transparent);color:var(--low)}.pill.INFERRED{background:color-mix(in srgb,var(--med) 20%,transparent);color:#a87400}
code{font:12px var(--mono);background:var(--soft);padding:1px 6px;border-radius:5px}
.finding{padding:16px 0;border-top:1px solid var(--line)}.finding:first-child{border-top:0;padding-top:0}.finding p{margin:6px 0}.finding small{color:var(--mute)}
.empty{color:var(--mute);padding:8px 0}
.banner{border-radius:12px;padding:12px 16px;background:color-mix(in srgb,var(--med) 14%,transparent);margin-bottom:16px;font-size:13px}
.src{display:grid;grid-template-columns:auto 1fr;font:12.5px/1.65 var(--mono);overflow:auto;border-radius:12px;background:var(--soft)}
.ln{padding:12px 12px 12px 16px;text-align:right;color:var(--mute);user-select:none;border-right:1px solid var(--line)}.code{padding:12px 16px;white-space:pre;margin:0}
.hl{background:color-mix(in srgb,var(--med) 30%,transparent);display:inline-block;width:100%}
.loading{color:var(--mute);padding:80px 0;text-align:center}
details{margin-top:10px}summary{cursor:pointer;color:var(--accent);font-size:12.5px;font-weight:550}
.step{padding:8px 0;border-top:1px dashed var(--line);font-size:12.5px}.step:first-of-type{border-top:0}
.step small,.ev{color:var(--mute)}.ev{margin-top:3px;font-size:12px}
.kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px}
@media (max-width:900px){.app{grid-template-columns:1fr}aside{position:static;height:auto;border-right:0;border-bottom:1px solid var(--line)}.hero{grid-template-columns:1fr;justify-items:center}.factor{grid-template-columns:1fr 56px}.factor .bar{grid-column:1/-1;order:3}}
</style></head><body><div class="app">
<aside><div class="brand"><i></i>PATCHWORK</div>
<label for="base">Base</label><input id="base" value="HEAD~1" spellcheck="false">
<label for="head">Head</label><input id="head" value="HEAD" spellcheck="false">
<button id="go">Assess change</button>
<h6>Explore</h6><div class="nav"><a id="ov">Repository overview</a></div>
<h6>History</h6><div id="hist"><div class="empty">No assessments yet.</div></div></aside>
<main id="out"><h1>Assess a change</h1><p class="sub">Choose a base and head revision, then run the assessment.</p></main></div>
<script>
const out=document.getElementById('out');let tab='summary',cur=null;
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const $=id=>document.getElementById(id);
const lvlColor=l=>({low:'var(--low)',medium:'var(--med)',high:'var(--high)',critical:'var(--crit)'}[String(l).toLowerCase()]||'var(--mute)');
async function api(p,q){const r=await fetch('/api/'+p+'?'+new URLSearchParams(q));const j=await r.json();if(!r.ok)throw new Error(j.error);return j}
function loc(rev,path,line){return '<a data-src="'+esc(rev)+'|'+esc(path)+'|'+(line||0)+'">'+esc(path)+(line?':'+line:'')+'</a>'}
function pill(t,c){return '<span class="pill '+esc(c||t)+'">'+esc(t)+'</span>'}
function bind(){out.querySelectorAll('[data-src]').forEach(a=>a.onclick=()=>{const p=a.dataset.src.split('|');showSource(p[0],p[1],+p[2])});
out.querySelectorAll('[data-graph]').forEach(a=>a.onclick=()=>showGraph(a.dataset.graph));
out.querySelectorAll('[data-tab]').forEach(a=>a.onclick=()=>{tab=a.dataset.tab;render()})}
function gauge(score,level,th){const R=80,C=Math.PI*R,f=Math.min(score,100)/100;
const mark=[th.MEDIUM,th.HIGH,th.CRITICAL].map(t=>{const a=Math.PI*(1-t/100),x1=100+(R-7)*Math.cos(a),y1=100-(R-7)*Math.sin(a),x2=100+(R+7)*Math.cos(a),y2=100-(R+7)*Math.sin(a);return '<line x1="'+x1+'" y1="'+y1+'" x2="'+x2+'" y2="'+y2+'" stroke="var(--panel)" stroke-width="3"/>'}).join('');
return '<svg class="gauge" viewBox="0 0 200 124" width="200" role="img" aria-label="Risk '+score+' of 100"><path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="var(--soft)" stroke-width="14" stroke-linecap="round"/><path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="'+lvlColor(level)+'" stroke-width="14" stroke-linecap="round" stroke-dasharray="'+(C*f)+' '+C+'"/>'+mark+'<text x="100" y="92" text-anchor="middle" font-size="40" font-weight="700" fill="var(--ink)">'+score+'</text><text x="100" y="116" text-anchor="middle" font-size="12" font-weight="600" letter-spacing="1.5" fill="'+lvlColor(level)+'">'+level.toUpperCase()+'</text></svg>'}
function summaryTab(a){const s=a.selection,i=a.impact;
let h='<div class="card"><div class="hero">'+gauge(a.risk.score,a.risk.level,a.risk.thresholds)+'<div><div class="stats">'+
[[a.breaking.length,'breaking findings'],[i.seeds.length,'changed components'],[i.impacts.length,'impacted components'],[s.summary.selectedFiles+' / '+s.summary.testFiles,'test files selected'],[a.durationMs+' ms','analysis time']].map(x=>'<div class="stat"><b>'+x[0]+'</b><span>'+x[1]+'</span></div>').join('')+'</div></div></div></div>';
h+='<div class="card"><h2>Why this score</h2>'+a.risk.factors.map(f=>{const r=f.max?f.points/f.max:0,c=r>=.75?'var(--crit)':r>=.5?'var(--high)':r>=.25?'var(--med)':'var(--low)';return '<div class="factor"><div class="n">'+esc(f.name)+'</div><div class="bar"><i style="width:'+(r*100)+'%;background:'+(f.points?c:'transparent')+'"></i></div><div class="pts"><b>'+f.points+'</b>/'+f.max+'</div><div class="d">'+esc(f.detail)+'</div></div>'}).join('')+'<p class="note">'+esc(a.risk.caveat)+'</p></div>';
return h}
function breakingTab(a){const h=a.head;if(!a.breaking.length)return '<div class="card"><div class="empty">No breaking changes found by the implemented rules.</div></div>';
return '<div class="card">'+a.breaking.map(b=>'<div class="finding">'+pill(b.severity)+' <code>'+esc(b.rule)+'</code><p><b>'+esc(b.component.symbol||b.component.path)+'</b> '+esc(b.modification)+'</p><small>'+esc(b.severityReason)+'. '+b.dependants.direct+' direct and '+b.dependants.indirect+' indirect dependants.</small><p>'+b.evidence.map(e=>loc(h,e.path,e.line)+' <small>'+esc(e.note)+'</small>').join('<br>')+'</p>'+(b.verification.length?'<small>Verify: '+b.verification.map(esc).join('; ')+'</small>':'')+'</div>').join('')+'</div>'}
function testsTab(a){const s=a.selection,h=a.head;
let x='<div class="card">'+(s.recommendation.mode==='full'?'<div class="banner"><b>Run the full suite.</b> '+s.recommendation.reasons.map(esc).join(' ')+'</div>':'<p>A targeted run is supported by the analysis: <b>'+s.summary.selectedFiles+' of '+s.summary.testFiles+'</b> test files.</p>');
x+=s.selected.length?'<table><tr><th>Test file</th><th>Why</th><th>Confidence</th></tr>'+s.selected.map(t=>'<tr><td>'+loc(h,t.path,0)+'</td><td>'+esc(t.because)+'</td><td>'+pill(t.confidence)+'</td></tr>').join('')+'</table>':'<div class="empty">No test files selected.</div>';
x+='</div>';if(s.uncovered.length)x+='<div class="card"><h2>No test reaches</h2><table><tr><th>Component</th><th>Detail</th></tr>'+s.uncovered.map(u=>'<tr><td>'+loc(h,u.path,0)+'</td><td>'+esc(u.detail)+'</td></tr>').join('')+'</table></div>';return x}
function changedTab(a){const i=a.impact,h=a.head;
let x='<div class="card"><table><tr><th>Component</th><th>Kind</th><th>Change</th><th>Can break users</th></tr>'+i.seeds.map(d=>'<tr><td>'+loc(h,d.path,0)+(d.symbol?' <code>'+esc(d.symbol)+'</code>':'')+'</td><td>'+esc(d.kind)+'</td><td>'+esc(typeof d.change==='string'?d.change:(d.change&&d.change.kind)||'modified')+(d.note?'<br><small>'+esc(d.note)+'</small>':'')+'</td><td>'+(d.potentiallyBreaking?pill('yes','high'):pill('no'))+'</td></tr>').join('')+'</table></div>';
if(i.insufficient.length)x+='<div class="card"><h2>Not analysable</h2><table>'+i.insufficient.map(d=>'<tr><td>'+(d.path?loc(h,d.path,0):'')+'</td><td>'+esc(d.reason)+'</td></tr>').join('')+'</table></div>';return x}
function impactTab(a){const i=a.impact,h=a.head,cap=300;
if(!i.impacts.length)return '<div class="card"><div class="empty">No affected components found in this window.</div></div>';
const nm=id=>{const p=id.indexOf('#');return p<0?loc(h,id,0):loc(h,id.slice(0,p),0)+' <code>'+esc(id.slice(p+1))+'</code>'};
const step=s=>'<div class="step">'+nm(s.from)+' <small>depends on</small> '+nm(s.to)+' '+pill(s.confidence)+'<br><small>'+esc(s.kind)+' via '+esc(s.rule)+(s.uses&&s.uses.length?' &middot; use: '+s.uses.map(esc).join(', '):'')+'</small>'+(s.evidence&&s.evidence.length?'<div class="ev">at '+s.evidence.map(e=>loc(h,e.path,e.line)).join(', ')+'</div>':'')+'</div>';
const card=m=>'<div class="finding"><p>'+loc(h,m.path,0)+(m.symbol?' <code>'+esc(m.symbol)+'</code>':'')+' '+pill(m.level)+' '+pill(m.confidence)+' '+pill(m.classification)+' '+pill(m.status)+(m.potentiallyBreaking?' '+pill('can break users','high'):'')+' <small>depth '+m.depth+'</small></p><p style="margin:6px 0"><b>Why affected:</b> '+esc(m.because)+'</p><small>'+esc(m.statusReason)+'</small>'+(m.explanation?'<p style="margin:6px 0"><small>Chain: '+esc(m.explanation)+'</small></p>':'')+(m.evidence&&m.evidence.length?'<p style="margin:6px 0">'+m.evidence.map(e=>loc(h,e.path,e.line)+' <small>'+esc(e.note)+'</small>').join('<br>')+'</p>':'')+(m.chain&&m.chain.length?'<details><summary>Dependency chain, '+m.chain.length+' edge'+(m.chain.length>1?'s':'')+', from the change to this component</summary>'+m.chain.map(step).join('')+'</details>':'')+'</div>';
return '<div class="card"><h2>Affected components</h2>'+i.impacts.slice(0,cap).map(card).join('')+(i.impacts.length>cap?'<p class="note">Showing '+cap+' of '+i.impacts.length+'. Use assess --json for all.</p>':'')+'</div>'}
function render(){if(!cur)return;const a=cur;
const T=[['summary','Summary'],['breaking','Breaking',a.breaking.length],['tests','Tests',a.selection.summary.selectedFiles],['changed','Changed',a.impact.seeds.length],['impact','Impacted',a.impact.impacts.length]];
const body={summary:summaryTab,breaking:breakingTab,tests:testsTab,changed:changedTab,impact:impactTab}[tab](a);
out.innerHTML='<h1>Change assessment</h1><p class="sub">'+esc(a.base.slice(0,10))+' .. '+esc(a.head.slice(0,10))+'</p><div class="tabs">'+T.map(t=>'<a data-tab="'+t[0]+'" class="'+(t[0]===tab?'on':'')+'">'+t[1]+(t[2]!==undefined?'<em>'+t[2]+'</em>':'')+'</a>').join('')+'</div>'+body;bind()}
async function showSource(rev,path,line){try{const s=await api('source',{rev,path});const L=s.text.split('\n');
out.innerHTML='<h1>'+esc(path.split('/').pop())+'</h1><p class="sub">'+esc(path)+' at '+esc(rev.slice(0,10))+' &nbsp; <a data-graph="'+esc(path)+'">dependencies</a> &nbsp; <a id="back">back</a></p><div class="card" style="padding:0;overflow:hidden"><div class="src"><div class="ln">'+L.map((_,i)=>i+1).join('<br>')+'</div><pre class="code">'+L.map((t,i)=>'<span id="L'+(i+1)+'" '+(i+1===line?'class="hl"':'')+'>'+esc(t)+'</span>').join('\n')+'</pre></div></div>';
bind();$('back').onclick=()=>cur?render():overview();const el=$('L'+line);if(el)el.scrollIntoView({block:'center'})}catch(e){out.innerHTML='<div class="card">'+esc(e.message)+'</div>'}}
async function showGraph(file){try{const r=$('head').value,g=await api('graph',{file,rev:r});
const rows=(es,k)=>es.length?'<table><tr><th>File</th><th>Kind</th><th>Confidence</th><th>Evidence</th></tr>'+es.map(e=>'<tr><td>'+loc(r,e[k].replace(/^(file|sym):/,'').split('#')[0],0)+'</td><td>'+esc(e.kind)+'</td><td>'+pill(e.confidence)+'</td><td>'+e.evidence.map(v=>loc(r,v.path,v.line)).join('<br>')+'</td></tr>').join('')+'</table>':'<div class="empty">None.</div>';
out.innerHTML='<h1>'+esc(file.split('/').pop())+'</h1><p class="sub">'+esc(file)+' &nbsp; <a data-src="'+esc(r)+'|'+esc(file)+'|0">source</a></p><div class="card"><h2>Imports <span class="pill">'+g.imports.length+'</span></h2>'+rows(g.imports,'to')+'</div><div class="card"><h2>Imported by <span class="pill">'+g.importedBy.length+'</span></h2>'+rows(g.importedBy,'from')+'</div>';bind()}catch(e){out.innerHTML='<div class="card">'+esc(e.message)+'</div>'}}
async function overview(){out.innerHTML='<div class="loading">Analysing repository...</div>';try{const o=await api('overview',{rev:$('head').value}),c=o.completeness,b=o.build;
const pct=x=>(x*100).toFixed(1)+'%';
out.innerHTML='<h1>Repository overview</h1><p class="sub">'+esc(o.commit.slice(0,10))+' &middot; analyzer '+esc(o.analyzerVersion)+'</p>'+
'<div class="card"><h2>Analysis completeness</h2><div class="stats"><div class="stat"><b>'+pct(c.ratio)+'</b><span>eligible files analysed</span></div><div class="stat"><b>'+c.parsed+'</b><span>parsed cleanly</span></div><div class="stat"><b>'+c.partial+'</b><span>parsed with errors</span></div><div class="stat"><b>'+c.failed+'</b><span>failed</span></div><div class="stat"><b>'+c.totalFiles+'</b><span>files in tree</span></div></div><p class="note">Skipped: '+(Object.keys(c.skipped).length?Object.entries(c.skipped).map(e=>esc(e[0])+' '+e[1]).join(', '):'none')+'</p></div>'+
'<div class="card"><h2>Dependency graph</h2><div class="stats"><div class="stat"><b>'+o.graph.nodes.file+'</b><span>files</span></div><div class="stat"><b>'+o.graph.nodes.symbol+'</b><span>symbols</span></div><div class="stat"><b>'+b.imports.total+'</b><span>imports ('+b.imports.unresolved+' unresolved)</span></div><div class="stat"><b>'+b.references.total+'</b><span>references ('+b.references.unresolved+' unresolved)</span></div></div></div>'+
'<div class="card"><h2>Languages</h2><div class="stats">'+Object.entries(o.languages).map(e=>'<div class="stat"><b>'+e[1]+'</b><span>'+esc(e[0])+'</span></div>').join('')+'</div></div>';bind()}catch(e){out.innerHTML='<div class="card">'+esc(e.message)+'</div>'}}
async function run(want){document.body.dataset.state='loading';out.innerHTML='<div class="loading">Analysing change...</div>';try{cur=await api('assess',{base:$('base').value,head:$('head').value});tab=['summary','breaking','tests','changed','impact'].includes(want)?want:'summary';render();document.body.dataset.state='ready';history()}catch(e){document.body.dataset.state='error';out.innerHTML='<div class="card"><h2>Could not assess</h2>'+esc(e.message)+'</div>'}}
async function history(){const h=await api('history',{});if(!h.length)return;$('hist').innerHTML=h.map(e=>'<div class="h" data-h="'+e.base+'|'+e.head+'"><b>'+e.base.slice(0,7)+'..'+e.head.slice(0,7)+'</b><small><span class="dot" style="background:'+lvlColor(e.risk.level)+'"></span>'+String(e.risk.level).toLowerCase()+' '+e.risk.score+' &middot; '+e.breaking+' breaking</small></div>').join('');
document.querySelectorAll('[data-h]').forEach(a=>a.onclick=()=>{const p=a.dataset.h.split('|');$('base').value=p[0];$('head').value=p[1];run()})}
const hp=new URLSearchParams(location.hash.slice(1));if(hp.get('theme'))document.documentElement.dataset.theme=hp.get('theme');if(hp.get('base'))$('base').value=hp.get('base');if(hp.get('head'))$('head').value=hp.get('head');
$('go').onclick=()=>run();$('ov').onclick=overview;history();if(hp.get('view')==='overview')overview();else if(hp.get('base'))run(hp.get('tab'));
</script></body></html>`;
