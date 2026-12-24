#!/usr/bin/env python3
"""macOS smoke test with a private room, a disposable tmux socket and no model calls."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import re

root = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else root
python = source / ".venv/bin/python"
if source.parent.name == "Resources":
    assert not (source.parent / "runtime-root.txt").exists()
    assert not (source / "config.local.toml").exists()
    assert not (source / "data").exists()
    for file in source.parent.parent.rglob("*"):
        if file.is_file():
            assert os.fsencode(Path.home()) not in file.read_bytes(), f"Build home in {file.name}"
with tempfile.TemporaryDirectory(prefix="cas-smoke-",dir="/tmp") as tmp:
    sandbox = Path(tmp).resolve()
    picker = sandbox / "picker-test"
    subprocess.run(["clang", "-fobjc-arc", "-framework", "AppKit", root / "desktop/src/folder.m",
                    root / "desktop/smoke-picker.m", "-o", picker], check=True)
    subprocess.run([picker], check=True, timeout=10)
    print("folder picker service failure + cancel and path entry OK", flush=True)
    runtime = sandbox / "engine"
    project = sandbox / "Sample Project"
    project.mkdir()
    (runtime / "desktop").mkdir(parents=True)
    for path in ("src", "static", "session_templates"):
        shutil.copytree(source / path, runtime / path)
    for path in ("coagent.py", "desktop/bridge.py", "config.toml", "VERSION"):
        shutil.copy2(source / path, runtime / path)
    tools = sandbox / "bin"
    tools.mkdir()
    tmux = source / "bin/tmux"
    if not tmux.exists():
        tmux = Path(shutil.which("tmux"))
    script = tools / "tmux"
    script.write_text(f'#!/bin/sh\nexec "{tmux}" -S "{sandbox}/socket" -f /dev/null "$@"\n')
    script.chmod(0o755)
    mock = tools / "room-demo"
    mock.write_text('#!/bin/sh\necho "Demo online"\nexec /bin/cat\n')
    mock.chmod(0o755)
    (runtime / "config.local.toml").write_text(
        '[agents.demo]\ncommand = "room-demo"\nlabel = "Demo"\n'
        '[agents.demoapi]\ntype = "api"\nlabel = "Demo API"\nmodel = "demo"\nbase_url = "http://127.0.0.1:1/v1"\n'
    )
    env = dict(HOME=str(sandbox), PATH=f"{tools}:/usr/bin:/bin:/usr/sbin:/sbin",
               COAGENT_DESKTOP_PYTHON=str(python), COAGENT_PROJECTS_ROOT=str(sandbox / "projects"),
               PYTHONDONTWRITEBYTECODE="1",LANG="en_US.UTF-8",TERM="xterm-256color")
    def cmd(*args):
        return subprocess.check_output([str(python),"-I","-B",*args],cwd=runtime,env=env,text=True,timeout=40)
    def bridge(action, *args):
        result = json.loads(cmd("desktop/bridge.py", action, *map(str,args)))
        if action != "list":
            print(action,args,result.get("ok",result.get("running")),flush=True)
        return result
    def agents():
        room=bridge("list")["projects"][0]
        return [a['name'] for a in room['agents'] if a['state']!='offline']
    def wait_for(expected):
        for _ in range(20):
            if sorted(agents())==sorted(expected):
                return
            time.sleep(.4)
        raise AssertionError((expected,agents()))
    try:
        room = bridge("open",project)
        assert room["running"]
        assert bridge("open",project)["port"] == room["port"]
        bridge("start",project,"demo")
        wait_for(["demo"])
        base=f"http://127.0.0.1:{room['port']}"
        html=urllib.request.urlopen(base+'/?desktop=1').read().decode()
        token=json.loads(re.search(r'window\.__SESSION_TOKEN__=("[^"]+")',html)[1])
        from websockets.sync.client import connect
        with connect(f"ws://127.0.0.1:{room['port']}/ws/agent/demo/screen?token={token}",origin=base,open_timeout=5) as ws:
            frame=json.loads(ws.recv(timeout=5))
            assert "Demo online" in frame.get('data',''),frame.get('type')
            ws.send(json.dumps({'type':'resize','cols':83,'rows':37}))
            ws.send(json.dumps({'type':'keys','keys':[{'text':'desktop-test'},'Enter']}))
            for i in range(8):
                frame=json.loads(ws.recv(timeout=5))
                if frame.get('rows')==37 and 'desktop-test' in frame['data']:
                    break
            else:raise AssertionError('missing terminal echo')
        print('terminal input + resize 83x37 OK',flush=True)
        pane = [str(script), 'list-panes', '-a', '-F', '#{pane_pid}']
        original_pid = subprocess.check_output(pane, env=env)
        restarted = bridge("restart-server",project)
        assert restarted["running"] and restarted["port"] == room["port"]
        assert token not in urllib.request.urlopen(base+'/').read().decode()
        wait_for(["demo"])
        assert subprocess.check_output(pane, env=env) == original_pid
        print('server restarted with a new token and the same agent process',flush=True)
        bridge("start",project,"demo")
        wait_for(["demo-1","demo-2"])
        bridge("restart",project,"demo-2")
        wait_for(["demo-1","demo-2"])
        bridge("stop",project,"demo-2")
        wait_for(["demo"])
        bridge("stop",project,"demo")
        wait_for([])
        bridge("start",project,"demoapi")
        wait_for(["demoapi"])
        bridge("stop",project,"demoapi")
        wait_for([])
        print('desktop smoke passed')
    finally:
        if (sandbox/'projects').exists():
            cmd('coagent.py','-C',str(project),'stop')
        subprocess.run([str(script),'kill-server'],env=env,capture_output=True)
