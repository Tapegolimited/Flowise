"""Offline service screen. Run only against two prebuilt local images."""
import contextlib,hashlib,json,math,pathlib,re,selectors,subprocess,sys,time
from datetime import datetime,timezone
fixtures=pathlib.Path(__file__).resolve().parent
cases=('control','updated','signed')
def check_image(image):
    if not re.fullmatch(r'tt-local/flowise:[a-z0-9._-]+', image):
        raise ValueError('Expected an isolated local Flowise fixture')
    ident=subprocess.check_output(['docker','image','inspect','--format','{{.Id}}',image],text=True).strip()
    assert re.fullmatch('sha256:[0-9a-f]{64}',ident)
    return ident
def utc(): return datetime.now(timezone.utc).isoformat()
def result(data): print(json.dumps(data,separators=(',',':')),flush=True)
def recv(proc):
    with selectors.DefaultSelector() as selector:
        selector.register(proc.stdout, selectors.EVENT_READ)
        until=time.monotonic()+100
        while time.monotonic()<until:
            if not selector.select(timeout=3):continue
            line=proc.stdout.readline()
            if not line:break
            if line.startswith(b'METRIC '):return json.loads(line[7:])
    raise RuntimeError('No synthetic measurement received')
@contextlib.contextmanager
def boot(label,image,round_id,verification=False):
    env=dict(TT_SERVICE_FIXTURE='1',HOST='127.0.0.1',HOME='/tmp',DISABLE_FLOWISE_TELEMETRY='true',
             DATABASE_TYPE='sqlite',DATABASE_PATH='/tmp/service/db',LOG_PATH='/tmp/service/logs',
             SECRETKEY_PATH='/tmp/service/db',STORAGE_TYPE='local',BLOB_STORAGE_PATH='/tmp/service/files',
             TT_WAIT_MS='150',TT_GUARDED=str(int(label=='signed')),TT_EXPECT_RANK_FETCH=str(int(label=='control')))
    cmd=['docker','run','--rm','-i','--network=none','--pull=never','--read-only','--cpus=2',
         '--memory=3600m','--pids-limit=300','--cap-drop=ALL','--security-opt=no-new-privileges',
         '--tmpfs','/tmp:rw,nosuid,nodev,mode=1777,size=900m','--mount',f'type=bind,src={fixtures},dst=/usr/src/flowise/tests,readonly']
    if verification:
        env.update(TT_GUARDED='1', TT_LOOP_PROBE='1', TT_EXPECT_RANK_FETCH='0')
        if label=='trial':
            for name in ['apiKey.js','validateKey.js']:
                local=fixtures.parent/'packages/server/dist/utils'/name
                assert local.is_file()
                cmd+=['--mount',f'type=bind,src={local},dst=/usr/src/flowise/packages/server/dist/utils/{name},readonly']
    for k,v in env.items():cmd+=['-e',k+'='+v]
    started=time.monotonic()
    proc=subprocess.Popen(cmd+[image,'node','tests/maintenance-latency.cjs'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,bufsize=0)
    try:
        info=recv(proc)
        assert info['guarded']==(label=='signed' or verification)
        assert info['idle']['cpuMax']=='200000 100000' and int(info['idle']['memoryMax'])==3600*1024**2
        result(dict(target=label,phase='boot',round=round_id,wallMs=round((time.monotonic()-started)*1000),**info))
        def run(phase,route,width,seq):
            data=dict(route=route,width=width,batch=seq)
            proc.stdin.write((json.dumps(data)+'\n').encode())
            measured=recv(proc)
            assert all(measured[k]==v for k,v in data.items())
            result(dict(target=label,phase=phase,**measured))
        yield run
    finally:
        if proc.poll() is None:
            with contextlib.suppress(BrokenPipeError):
                proc.stdin.write(b'end\n')
                proc.stdin.close()
        try:
            code=proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            proc.terminate()
            proc.wait(timeout=15)
            raise RuntimeError('Fixture process did not close')
        if code!=0:raise RuntimeError('Fixture process terminated with error')
def by_turn(names,start):
    return names[start%len(names):]+names[:start%len(names)]
def verifier(image,order):
    base=check_image(image)
    assert order in (0,1)
    files={name:hashlib.sha256((fixtures.parent/'packages/server/dist/utils'/name).read_bytes()).hexdigest() for name in ('apiKey.js','validateKey.js')}
    labels=('ordinary','trial')
    result(dict(phase='plan',utc=utc(),image=base,order=order,trial=files,targets=labels,external=False,warm=480,prime=4))
    with contextlib.ExitStack() as stack:
        services={k:stack.enter_context(boot(k,base,0,True)) for k in by_turn(labels,order)}
        for route in range(2):
            for name in by_turn(labels,order+route):services[name]('prime',route,1,0)
        for width in ([1,3] if not order else [3,1]):
            for batch in range(60//width):
                for route in by_turn([0,1],order+batch):
                    for name in by_turn(labels,order+route+batch):
                        services[name]('warm',route,width,batch)
    result(dict(phase='end',utc=utc()))
def main():
    assert len(sys.argv)==4
    if sys.argv[1]=='verify':
        return verifier(sys.argv[2],int(sys.argv[3]))
    order=int(sys.argv[3])
    assert order in (0,1,2)
    original,changed=map(check_image,sys.argv[1:3])
    images=dict(control=original,updated=changed,signed=changed)
    hashes={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in (pathlib.Path(__file__),fixtures/'maintenance-service.cjs',fixtures/'maintenance-provider.cjs',fixtures/'maintenance-latency.cjs')}
    result(dict(phase='plan',utc=utc(),images=images,order=order,hashes=hashes,external=False,expectedCold=30,expectedWarm=360,warmups=6))
    with contextlib.ExitStack() as stack:
        services={}
        for i in range(10):
            for label in by_turn(cases,order+i):
                client=boot(label,images[label],i)
                if i==9:
                    services[label]=stack.enter_context(client)
                    services[label]('cold',i%2,1,i)
                else:
                    with client as run:run('cold',i%2,1,i)
        for route in range(2):
            for label in by_turn(cases,order+route):services[label]('prime',route,1,0)
        for width in ([1,3] if order%2==0 else [3,1]):
            for batch in range(30//width):
                for route in by_turn([0,1],batch+order):
                    for label in by_turn(cases,order+batch+route):
                        services[label]('warm',route,width,batch)
    result(dict(phase='end',utc=utc()))
if __name__=='__main__':main()
