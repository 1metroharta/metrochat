import fs from 'fs';
const rules=JSON.parse(fs.readFileSync('database.rules.json','utf8')).rules;
const html=fs.readFileSync('index.html','utf8');

// --- 1. collect ref(db, ...) sites with their caller function and normalized path ---
const sites=[];
const re=/ref\(\s*db\s*,/g; let m;
while((m=re.exec(html))){
  const start=m.index;
  // caller name: last identifier before "(ref"
  const before=html.slice(Math.max(0,start-80),start);
  const cm=before.match(/([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*(?:query\s*\(\s*)?$/);
  const caller=cm?cm[1]:'?';
  // balanced arg
  let j=start+html.slice(start).indexOf(',')+1; let depth=1,q=null,res='';
  for(;j<html.length;j++){const c=html[j];
    if(q){res+=c;if(c==='\\'){res+=html[++j];continue;}if(c===q)q=null;continue;}
    if(c==='"'||c==="'"||c==='`'){q=c;res+=c;continue;}
    if(c==='('||c==='['||c==='{')depth++;
    if(c===')'||c===']'||c==='}'){depth--;if(depth===0)break;}
    if(c===','&&depth===1)break;
    res+=c;}
  const line=html.slice(0,start).split('\n').length;
  // normalize: template expr -> X, split concatenation parts
  let e=res.trim();
  e=e.replace(/\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g,'X');
  const parts=[];
  let cur='',qq=null;
  for(let k=0;k<e.length;k++){const c=e[k];
    if(qq){cur+=c;if(c===qq)qq=null;continue;}
    if(c==='"'||c==="'"||c==='`'){qq=c;cur+=c;continue;}
    if(c==='+'){parts.push(cur);cur='';continue;}
    cur+=c;}
  parts.push(cur);
  const joined=parts.map(p=>{p=p.trim();
    const lm=p.match(/^(['"`])([\s\S]*)\1$/);
    if(lm) return lm[2];
    return /^[A-Za-z0-9_$.]+$/.test(p)?'X':(/^[0-9]+$/.test(p)?p:'');
  }).join('');
  const path=joined.replace(/\/{2,}/g,'/').replace(/^\/|\/$/g,'');
  if(!path||!path.includes('/')) continue;
  if(!/^[A-Za-z_]/.test(path.split('/')[0])) continue;
  sites.push({line,caller,path});
}
const wr=new Set(['set','update','remove','runTransaction','push','onDisconnect']);
const rd=new Set(['get','onValue','onChildAdded','query']);
const RO_WRITE_ALLOWED=new Set(['admins','app_config','.info']);

function evalCond(cond, env){
  if(typeof cond!=='string') return cond===true;
  let s=cond;
  s=s.replace(/root\.child\('admins'\)\.child\(auth\.uid\)\.exists\(\)/g, env.admin?'true':'false');
  s=s.replace(/auth\.uid\s*===\s*\$([A-Za-z0-9_]+)/g,(x,w)=>{
    const v=env.segs[w]!==undefined?env.segs[w]:'__missing__';
    return String(env.uid===v);
  });
  s=s.replace(/auth\s*!=\s*null/g,String(env.auth));
  s=s.replace(/newData\.child\('confirmed'\)\.exists\(\)/g, env.isDelete?'false':'true');
  s=s.replace(/newData\.child\('confirmed'\)\.val\(\)\s*!==\s*true/g, env.isDelete?'true':'false');
  try{ return Function('return ('+s+')')(); }catch(e){ return null; }
}
function walk(path, env){
  const segs=path.split('/').filter(Boolean);
  let node=rules, read=false, write=false;
  for(let i=0;;i++){
    if(node['.read']!==undefined && evalCond(node['.read'],env)===true) read=true;
    if(node['.write']!==undefined && evalCond(node['.write'],env)===true) write=true;
    if(i>=segs.length) break;
    const seg=segs[i];
    // owner ctx: wildcard value equals env.uid
    let child=node[seg];
    if(child===undefined){
      for(const k of Object.keys(node)){
        if(k[0]==='$'){
          child=node[k];
          env.segs[k.slice(1)]=seg==='X'?env.uid:seg;
          break;
        }
      }
    }
    if(child===undefined||typeof child!=='object') break;
    node=child;
  }
  return {read,write};
}
function envBase(isDelete){return {auth:true,uid:'me',admin:false,isDelete:!!isDelete,segs:{}};}
const fails=[]; const seen=new Set(); const stats={checked:0,reads:0,writes:0};
for(const s of sites){
  if(seen.has(s.path+'|'+s.caller)) continue;
  seen.add(s.path+'|'+s.caller);
  const kind = wr.has(s.caller)?'write':(rd.has(s.caller)?'read':null);
  if(!kind||s.caller==='?'||s.path.startsWith('X/')) continue;
  const r=walk(s.path, envBase(kind==='write'&&s.caller==='remove'));
  stats.checked++;
  if(kind==='write'){stats.writes++; if(!r.write && !RO_WRITE_ALLOWED.has(s.path.split('/')[0])) fails.push(['WRITE',s.path,s.line,s.caller]);}
  else {stats.reads++; if(!r.read) fails.push(['READ',s.path,s.line,s.caller]);}
}
console.log(JSON.stringify(stats));
console.log('FAILURES:',fails.length);
for(const f of fails) console.log(' ',f.join('  '));
// indexOn checks
const needed=[];
for(const mm of html.matchAll(/query\(\s*ref\(\s*db\s*,\s*(`[^`]*`|'[^']*'|"[^"]*")\s*\)\s*,\s*orderByChild\(\s*'([^']+)'\s*\)/g)){
  needed.push([mm[1].replace(/[`'"]/g,'').replace(/\$\{[^}]*\}/g,'X'), mm[2]]);
}
let idxFail=0;
for(const [raw,child] of needed){
  let node=rules, ok=false;
  for(const seg of raw.split('/').filter(Boolean)){
    if(!node||typeof node!=='object') break;
    let nx=node[seg];
    if(nx===undefined){for(const k of Object.keys(node)){if(k[0]==='$'){nx=node[k];break;}}}
    node=nx;
  }
  if(node&&Array.isArray(node['.indexOn'])&&node['.indexOn'].includes(child)) ok=true;
  if(!ok){idxFail++;console.log('MISSING indexOn',raw,child);}
}
console.log('indexOn failures:',idxFail);
if(idxFail) process.exitCode=1;

// dedupe path list
const uniq=[...new Set(sites.map(s=>s.path))].sort();
console.log('distinct path patterns:',uniq.length);
console.log('paths file list omitted; run count above');
process.exit(fails.length?1:0);
