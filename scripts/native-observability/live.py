"""Read-only hi harness discovery; adapted from EventLab live-binding.mjs (same repository).
Connection tokens remain server-side. Never accepts arbitrary runtime URLs from HTTP.
"""
import hashlib,json,subprocess,sqlite3
from pathlib import Path
from urllib.parse import urlsplit,quote
from urllib.request import Request,build_opener,HTTPRedirectHandler,ProxyHandler
from urllib.error import HTTPError,URLError
from native_store import latest_db,connect_readonly,rollout_catalog
class NoRedirect(HTTPRedirectHandler):
 def redirect_request(self,*args): return None

def command(*args):
 result=subprocess.run(args,capture_output=True,text=True,timeout=8)
 return result.stdout if result.returncode==0 else ''
def listeners(port=None):
 output=command('/usr/sbin/lsof','-nP','-iTCP'+(':'+str(port) if port else ''),'-sTCP:LISTEN','-Fpc')
 return sorted(set(int(x[1:]) for x in output.splitlines() if x.startswith('p') and x[1:].isdigit()))
def cwd(pid):
 return next((x[1:] for x in command('/usr/sbin/lsof','-a','-p',str(pid),'-d','cwd','-Fn').splitlines() if x.startswith('n')),None)
def valid_config(config):
 u=urlsplit(config.get('url',''))
 return u.scheme=='http' and u.hostname=='127.0.0.1' and not(u.username or u.password or u.query or u.fragment) and u.path in ('','/') and isinstance(config.get('token'),str) and bool(config['token']) and isinstance(config.get('agentId'),str)
def native_count(agent):
 return sum(1 for c in agent.get('conversations',[]) for s in c.get('nativeSessions',[]) if s.get('nativeSessionId') and s.get('kind') in (None,'codex'))

def account_native_count(account):
 return sum(native_count(agent) for agent in account.get('agents',[]))

class Discovery:
 def __init__(self, data_roots=()): self.bindings={};self.data_roots=tuple(Path(p) for p in data_roots)
 def discover(self):
  home=Path.home();roots={home/'Library/Application Support/HH/data',*self.data_roots};processes={};active_roots=set()
  for pid in listeners():
   name=command('/bin/ps','-p',str(pid),'-o','comm=').strip()
   if 'node' in name.lower() or 'hh' in name.lower():
    directory=cwd(pid);processes[pid]=(name,directory)
    if directory:
     roots.add(Path(directory)/'.runtime/data')
     config_file=Path(directory)/'hh.json'
     if config_file.is_file():
      try: config_data=json.loads(config_file.read_text())
      except (OSError,json.JSONDecodeError):config_data={}
      data_root=config_data.get('storage',{}).get('dataRoot')
      if data_root:
       location=Path(data_root).expanduser();location=location if location.is_absolute() else Path(directory)/location
       roots.add(location);active_roots.add(location.resolve())
  projects=home/'workspace/project'
  if projects.exists(): roots.update(p/'.runtime/data' for p in projects.iterdir() if p.is_dir() and p.name.startswith('hh-proactive-pa'))
  files=set()
  for root in roots:
   files.add(root/'desktop-connection.json');files.update(root.glob('native/*/desktop-connection.json'))
  items=[];seen=set();bindings={}
  for file in sorted(files,key=lambda f:(not any(f.resolve().is_relative_to(r) for r in active_roots),str(f))):
   try: config=json.loads(file.read_text())
   except (OSError,json.JSONDecodeError):continue
   if not valid_config(config):continue
   u=urlsplit(config['url']);pids=listeners(u.port or 80)
   if len(pids)!=1:continue
   pid=pids[0];key=(pid,config['url'],config.get('scope',{}).get('tenantId'),config.get('scope',{}).get('accountId'),config['agentId'])
   if key in seen:continue
   seen.add(key);identifier=hashlib.sha256((str(file)+repr(key)).encode()).hexdigest()[:24]
   name,directory=processes.get(pid,(command('/bin/ps','-p',str(pid),'-o','comm=').strip(),cwd(pid)))
   root=Path(str(file).split('/native/')[0]) if '/native/' in str(file) else file.parent
   item={'id':identifier,'pid':pid,'port':u.port or 80,'runtimeUrl':config['url'],'processName':name,'worktree':directory,'dataRoot':str(root),'tenantId':config.get('scope',{}).get('tenantId'),'accountId':config.get('scope',{}).get('accountId'),'agentId':config['agentId']}
   bindings[identifier]={'public':item,'file':file,'config':config};items.append(item)
  self.bindings=bindings
  return {'items':items,'notice':'根据本机 hi harness 连接文件和监听进程发现；选择后核验身份。尚未读取会话正文。'}
 def binding(self,identifier):
  if identifier not in self.bindings:raise ValueError('实例列表已变化，请刷新并重新选择')
  b=self.bindings[identifier];config=json.loads(b['file'].read_text());public=b['public']
  if config!=b['config'] or listeners(public['port'])!=[public['pid']]:raise ValueError('hi harness 已退出或连接已变化，请刷新实例列表')
  return b
 def get(self,b,path,agent=None):
  config=b['config'];request=Request(config['url'].rstrip('/')+path,headers={'Authorization':'Bearer '+config['token'],'X-Agent-Id':agent or config['agentId']})
  try:
   with build_opener(ProxyHandler({}),NoRedirect()).open(request,timeout=8) as response:return json.load(response)
  except (HTTPError,URLError) as e:raise ValueError('hi harness 只读查询失败：'+str(getattr(e,'code','连接不可用'))) from None
 def select(self,identifier,agent=None,scope=None):
  from hh_store import discover_store
  b=self.binding(identifier);store=discover_store(b['public']['dataRoot'])
  if not store.get('available') or not any(account_native_count(a) for a in store.get('accounts',[])):
   from workspace_store import discover_workspace_store
   candidate=discover_workspace_store(b['public'])
   if candidate.get('available') and (not store.get('available') or any(account_native_count(a) for a in candidate.get('accounts',[]))):
    candidate['warnings']=store.get('warnings',[])+candidate.get('warnings',[])
    store=candidate
  accounts=[]
  for account in store.get('accounts',[]):
   entry=dict(account);entry['id']=hashlib.sha256((str(entry.get('tenantId'))+':'+str(entry.get('accountId'))).encode()).hexdigest()[:20];accounts.append(entry)
  selected=next((x for x in accounts if x['id']==scope),None) if scope else max(accounts,key=account_native_count,default=None)
  if scope and not selected:raise ValueError('请选择该实例本地存储中的账号')
  agents=(selected or {}).get('agents',[])
  chosen=next((x for x in agents if x.get('agentId')==agent),None) if agent else max(agents,key=native_count,default=None)
  if agent and not chosen:raise ValueError('Agent不属于所选本地存储账号')
  return {'instance':b['public'],'source':store.get('source','local-storage-metadata'),'authenticated':False,'accounts':[{'id':x['id'],'accountId':x.get('accountId'),'tenantId':x.get('tenantId')} for x in accounts],'scope':(selected or {}).get('id'),'identity':{'accountId':(selected or {}).get('accountId'),'tenantId':(selected or {}).get('tenantId')},'agents':{'items':[{'agentId':x.get('agentId'),'name':x.get('name'),'nativeThreadCount':sum(len(c.get('nativeSessions',[])) for c in x.get('conversations',[]))} for x in agents]},'agentId':(chosen or {}).get('agentId'),'conversations':{'items':(chosen or {}).get('conversations',[])},'available':store.get('available',bool(accounts)),'notice':('按工作目录候选关联，不是 hi harness 业务数据库映射；业务账号未核验。' if store.get('source')=='workspace-association' else '本地只读存储视角，不代表当前App登录账号。')+(' '.join(store.get('warnings',[])) if store.get('warnings') else ''),'warnings':store.get('warnings',[])}
 def conversation(self,identifier,conversation_id,agent=None,native=None,scope=None):
  b=self.binding(identifier);selection=self.select(identifier,agent,scope);available=selection['conversations']
  snapshot=next((x for x in available.get('items',[]) if x.get('conversationId')==conversation_id),None)
  if not snapshot:raise ValueError('请选择该本地账号/Agent下的业务会话')
  sessions=snapshot.get('nativeSessions',[]);allowed={x.get('nativeSessionId') for x in sessions}
  if native and native not in allowed:raise ValueError('原生线程不属于所选 hi harness 业务会话')
  selected=next((x for x in sessions if x.get('nativeSessionId')==native),None) if native else (sessions[-1] if sessions else None)
  if not selected:raise ValueError('此会话没有已保存的原生线程映射')
  if selected.get('kind') not in (None,'codex'):raise ValueError('所选会话线程不是Codex，无法显示Codex原生上下文')
  thread=selected.get('nativeSessionId')
  homes={Path(selected['codexHome'])} if selected.get('codexHome') else {Path.home()/'.codex'};root=Path(b['public']['dataRoot']);profiles=[root.parent/'runtime-profiles.json']
  if b['public'].get('worktree'):
   cwd_path=Path(b['public']['worktree']);profiles.append(cwd_path/'.runtime/runtime-profiles.json')
   config_path=cwd_path/'hh.json'
   if config_path.is_file():
    runtime_path=json.loads(config_path.read_text()).get('runtimeConfigPath')
    if runtime_path:
     path=Path(runtime_path).expanduser();profiles.append(path if path.is_absolute() else cwd_path/path)
  for profile in profiles:
   if not profile.is_file():continue
   data=json.loads(profile.read_text())
   for p in data.get('profiles',[]):
    if p.get('codexHome'):
     path=Path(p['codexHome']).expanduser();homes.add(path if path.is_absolute() else profile.parent/path)
  errors=[]
  for home in homes:
   database=latest_db(home,'state')
   if not database:continue
   try:
    with connect_readonly(database) as c:
     found=c.execute('SELECT 1 FROM threads WHERE id=?',(thread,)).fetchone()
   except sqlite3.Error as error:
    errors.append(str(error));found=any(row['id']==thread for row in rollout_catalog(home))
   if found:
    return home,thread,{'conversationId':conversation_id,'title':snapshot.get('title'),'nativeThreadId':thread,'runId':snapshot.get('runId'),'purpose':snapshot.get('purpose'),'goalId':snapshot.get('goalId'),'instance':b['public'],'sessions':[{k:x.get(k) for k in ['sessionId','nativeSessionId','kind','createdAt']} for x in sessions],'agentId':selection['agentId'],'accountId':selection['identity']['accountId'],'tenantId':selection['identity']['tenantId'],'source':selection['source'],'authenticated':False}
  if errors:raise ValueError('已确认业务线程，但部分Codex元数据不可读：'+'; '.join(errors))
  raise ValueError('已找到业务会话，但原生线程不在已知Codex存储中；可能在另一台机器、已清理或使用自定义CODEX_HOME。可在高级入口指定Codex home启动。')
