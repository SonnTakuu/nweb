#!/usr/bin/env python3
"""NWEB display check against an already open Duo simulator WKWebView."""
import argparse
import importlib.util
import json
import re
import time
from pathlib import Path


SCENES = (
    ('feed', '/posts/home', None, None, None),
    ('settings', '/posts/home/~settings', None, None, None),
    ('notifications', '/posts/home/~settings/notif', None, None,
     "document.querySelectorAll('#sx .t056-time-row input').length === 2"),
    ('chat-list', '/chat/list', None, None, None),
    ('chat-thread', '/chat/list', '#chat .imrows .imr', "document.querySelector('#chat .imrows .imr').click()",
     "location.pathname.startsWith('/chat/list/~c/')"),
    ('albums', '/photos/albums', None, None, None),
    ('people', '/photos/people', None, None, None),
    ('timeline', '/photos/timeline', None, None, "document.querySelector('#tl .tlc') && TL.s && TL.el && TL.s.W === TL.el.clientWidth"),
    ('search', '/photos/timeline', '#tl .tlc', "document.querySelector('#fbtn').click()", None),
    ('search-results', '/photos/timeline', '#tl .tlc',
     "document.querySelector('#fbtn').click(); document.querySelector('[data-phsqk=photo]').click()",
     "document.querySelector('#phsg [data-phsi]')"),
    ('memory', '/photos/timeline', '.memcover', "document.querySelector('.memcover').click()", None),
    ('backup', '/photos/timeline', '#tl .tlc', 'bkOpen()', None),
)


def run(args):
    spec = importlib.util.spec_from_file_location('inspector', args.inspector)
    if spec is None or spec.loader is None:
        raise SystemExit('Invalid Inspector helper path')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    rule = Path(__file__).with_name('duo-content-edge.js').read_text()
    identity = (
        f'location.origin === {json.dumps(args.origin)} && '
        f'typeof BUILDID !== "undefined" && BUILDID === {json.dumps(args.build)} && '
        'typeof API !== "undefined" && API.live && typeof meU === "function" && !!meU()'
    )

    def attach():
        inspector = module.Inspector(args.udid)
        page = inspector.find_page(args.udid, args.bundle, args.origin + '/', wait=15)
        if not page:
            inspector.s.close()
            raise SystemExit('No app WKWebView at the supplied test origin')
        inspector.attach(page[0], page[1])
        return inspector

    results = []
    ins = attach()
    try:
        if not ins.wait_value(f'{identity} ? true : null', 12):
            raise SystemExit('Expected build or signed-in test session not reached')
        for scene, path, trigger, action, ready in SCENES:
            try:
                stamp = ins.eval('performance.timeOrigin')
                ins.eval(f'setTimeout(() => location.assign({json.dumps(args.origin + path)}), 50); true')
                time.sleep(.5)
                ins.s.close()
                ins = attach()
                opened = (f'{identity} && performance.timeOrigin !== {stamp} && '
                          f'location.pathname === {json.dumps(path)} && '
                          'document.documentElement.matches("html.dqcb.natchrome:not(.coll)")')
                if not ins.wait_value(f'{opened} ? true : null', 12):
                    raise SystemExit('Expected native route not reached')
                if action:
                    if not ins.wait_value(f'document.querySelector({json.dumps(trigger)}) ? true : null', 12):
                        raise SystemExit('Navigation entry not reached')
                    ins.eval(f'(() => {{ {action}; return true; }})()')
                # Sample stable geometry (even when wrong), not only successfully aligned boxes.
                measure = f'{rule}({json.dumps(scene)})'
                expression = f'''(() => {{
                    if (!({identity}) || !({ready or 'true'})) return null;
                    const edge = {measure};
                    if (!edge.boxes?.length) return null;
                    const times = {json.dumps(scene)} === 'notifications' ?
                        Array.from(document.querySelectorAll('#sx .t056-time-row input'),
                            e => e.getBoundingClientRect().top) : [];
                    const value = JSON.stringify({{...edge, times}});
                    const stable = window.__duoEdgeLast === value;
                    window.__duoEdgeLast = value;
                    return stable ? value : null;
                }})()'''
                sample = ins.wait_value(expression, 16)
                if not sample:
                    raise SystemExit('Expected native content not reached')
                result = json.loads(sample)
            except SystemExit as error:
                result = {'scene': scene, 'ok': False, 'unreached': True, 'issue': str(error)}
                results.append(result)
                print(json.dumps(result, ensure_ascii=False), flush=True)
                # Stop if the next navigation no longer has a known starting point.
                break
            results.append(result)
            print(json.dumps(result, ensure_ascii=False), flush=True)
    finally:
        ins.s.close()
    if len(results) != len(SCENES) or any(result.get('unreached') for result in results):
        return 2
    return int(not all(result['ok'] for result in results))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--udid', required=True, help='dedicated Duo leased via sim-slot')
    parser.add_argument('--origin', required=True, help='loopback origin serving the test build')
    parser.add_argument('--build', required=True, help='expected frontend build ID (version.json build)')
    parser.add_argument('--bundle', required=True, help='bundle ID of the installed Debug test app')
    parser.add_argument('--inspector', type=Path, required=True, help='path to the existing sim-webinspector-login.py helper; no credentials are read by this runner')
    args = parser.parse_args()
    if not re.fullmatch(r'http://127\.0\.0\.1:[0-9]+', args.origin):
        parser.error('--origin must be http://127.0.0.1:<test port>')
    try:
        return run(args)
    except (OSError, SystemExit) as error:
        print(f'UNREACHED: {error}')
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
