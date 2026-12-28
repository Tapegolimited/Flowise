"""Isolated SQLite rehearsal. Keep each synthetic, quiesced snapshot in RAM only."""
import hashlib
import json
import pathlib
import re
import subprocess
import sys
import time

if len(sys.argv) != 3 or not all(re.fullmatch(r"[A-Za-z0-9./:@_-]+",arg) and not arg.startswith('-') for arg in sys.argv[1:]):
    raise SystemExit("Expected two local image names, control and candidate")
before, after = sys.argv[1:]
script = pathlib.Path(__file__).with_suffix(".cjs").resolve()
command = """set -eu
umask 077
mkdir -p /tmp/fixture/.flowise
if test "$1" != seed; then tar xf - -C /tmp/fixture; fi
node /fixture.cjs "$1" >/tmp/check.log || { tail -8 /tmp/check.log >&2; exit 1; }
cat /tmp/result >&2
tar cf - -C /tmp/fixture .flowise"""
env = dict(TT_LOCAL_RECOVERY='1', HOST='127.0.0.1', PORT='3000', DATABASE_TYPE='sqlite', LOG_PATH='/tmp/log',
           HOME='/tmp/fixture', DATABASE_PATH='/tmp/fixture/.flowise', SECRETKEY_PATH='/tmp/fixture/.flowise',
           BLOB_STORAGE_PATH='/tmp/fixture/.flowise/storage', STORAGE_TYPE='local', DISABLE_FLOWISE_TELEMETRY='true')
def image(name):
    return subprocess.check_output(['docker','image','inspect','--format','{{.Id}}',name],text=True).strip()
baseline=image(before)
candidate=image(after)
print(json.dumps(dict(control=baseline, candidate=candidate, externalNetwork=False, synthetic=True)),flush=True)

def step(target, stage, snapshot=b""):
    start=time.monotonic()
    args=['docker','run','-i','--rm','--pull=never','--read-only','--network=none','--cap-drop=ALL','--security-opt=no-new-privileges',
          '--tmpfs','/tmp:rw,nosuid,nodev,size=800m,mode=1777','--pids-limit=260','--memory=3500m',
          '--mount',f'type=bind,src={script},dst=/fixture.cjs,readonly']
    for k,v in env.items():
        args.extend(['-e',f'{k}={v}'])
    result=subprocess.run([*args,target,'sh','-c',command,'rehearsal',stage],input=snapshot,capture_output=True,timeout=195)
    if result.returncode:
        raise RuntimeError(result.stderr.decode(errors='replace')[-1300:])
    report=json.loads(result.stderr.decode())
    report['durationMs']=round((time.monotonic()-start)*1000)
    report['snapshotDigest']=hashlib.sha256(result.stdout).hexdigest()
    assert len(result.stdout)>10240 and report["stage"]==stage
    print(json.dumps(report),flush=True)
    return report, result.stdout

initial, original=step(baseline, 'seed')
restored, _=step(baseline, 'restore', original)
new, advanced=step(candidate, 'advance', original)
restarted, final=step(candidate,'restart',advanced)
reverted, _=step(baseline,'revert',final)
for item in [restored, new, restarted, reverted]:
    for k in ['nodes','credentials','migrationDigest','nodeDigest','credentialDigest']:
        if initial[k]!=item[k]:
            raise RuntimeError(f"Changed {k} between seed and {item['stage']}")
assert new['acknowledgedRows']==restarted['acknowledgedRows']==reverted['acknowledgedRows']==22
print(json.dumps(dict(lostAcknowledged=0,duplicates=0,rollbackAndValidationMs=reverted['durationMs'],
                      restoreAndValidationMs=restored['durationMs'],engine="sqlite",jobCount=0)),flush=True)
