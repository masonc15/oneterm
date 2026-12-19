#!/usr/bin/env python3
"""Remote end of the phrixus shortcut. Operate only on the original zmx server."""
import json
import re
import subprocess
import sys
from urllib.parse import unquote, urlsplit


def zmx(*args):
    return subprocess.check_output(['zmx', *args], text=True, timeout=4)


def lookup(name):
    if not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}', name) or name in ('ls', 'kill'):
        raise ValueError('invalid session name')
    for line in zmx('list').splitlines():
        fields = {}
        for part in line.strip().split('\t'):
            key, _, value = part.partition('=')
            fields.setdefault(key, value)
        if fields.get('name') == name:
            return dict(identity='%d-%d' % (int(fields['pid']), int(fields['created'])),
                        clients=int(fields['clients']), cwd=unquote(urlsplit(fields.get('cwd', '')).path),
                        detached=fields.get('oneterm'), keep=fields.get('keep') == '1')
    return None


def control(action, name, expected=None, link=None):
    row = lookup(name)
    if not row or (expected and row['identity'] != expected):
        return None
    if action == 'status':
        return row
    if not expected or not re.fullmatch(r'[0-9A-Fa-f-]{36}', link or ''):
        raise ValueError('missing session identity')
    if action == 'close':
        # A delayed watcher must never kill a replacement session or another client.
        if row['clients'] == 0 and row['detached'] != link:
            zmx('kill', name)
        return row
    if action not in ('stash', 'crash') or (action == 'stash' and row['clients'] != 1):
        return None
    zmx('set', name, 'keep=1', 'oneterm=' + link)
    after = lookup(name)
    if after and after['identity'] == expected and after['keep'] and after['detached'] == link:
        return after
    return None


if __name__ == '__main__':
    if sys.argv[1:2] == ['check']:
        if not control('status', sys.argv[2], sys.argv[3]):
            sys.exit('phrixus: saved session is gone or its name was reused')
    else:
        print(json.dumps(control(**json.load(sys.stdin))))
