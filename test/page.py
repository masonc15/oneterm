"""Optional browser regression checks: uv run --with playwright python test/page.py.

Intercept every request. No hub, agent, real tabs or live stash required.
"""
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

WEB = Path(__file__).resolve().parents[1] / 'web'
URL = 'http://oneterm.test/'
now = int(time.time() * 1000)


def item(key, kind, **extra):
    return dict(id=key, kind=kind, status='stashed', tabKey=key, cwd='/tmp/repo',
                cwdShort='/tmp/repo', title='Terminal ' + key, **extra)


state = dict(mac=dict(online=True), groups=[
    dict(id='g1', createdAt=now, name='Current', items=[
        item('one', 'pi', lastUser='Merge a patch'),
        item('two', 'codex', summary='Ready for review'),
        item('three', 'shell', remote=dict(host='nuada')),
        item('four', 'shell', remote=dict(host='phrixus'), live=dict(state='detached', checkedAt=now)),
    ]),
    dict(id='g2', createdAt=0, note='Archive', items=[item('five', 'claude')]),
])
posts = []


def route_request(route):
    req = route.request
    path = req.url.removeprefix(URL)
    if not path:
        route.fulfill(path=WEB / 'index.html')
    elif path.startswith('fonts/'):
        route.fulfill(path=WEB / path)
    elif path == 'api/state':
        route.fulfill(json=state)
    elif path in ('api/restore', 'api/delete'):
        posts.append((path, req.post_data_json))
        route.fulfill(json=dict(restored=[], missing=[], deleted=1))
    else:
        route.abort()


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    page = browser.new_page()
    errors = []
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.on('dialog', lambda dialog: dialog.accept())
    page.route('**/*', route_request)
    page.goto(URL)
    rows = page.locator('li.item:visible')
    search = page.get_by_role('searchbox')
    kind = page.get_by_role('combobox')
    expect(rows).to_have_count(4)
    expect(page.locator('.chip')).to_have_text('Running · detached')
    search.fill('archive CLAUDE')
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text('Terminal five')
    search.fill('current PATCH')
    kind.select_option('codex')
    expect(page.locator('.empty')).to_contain_text('No matching')
    search.fill('REVIEW repo')
    expect(rows).to_have_count(1)
    for action in ('Restore', 'Delete'):
        with page.expect_request(URL + 'api/' + action.lower()):
            page.get_by_role('button', name=action + ' matches').click()
    assert posts == [('api/restore', {'itemIds': ['two']}), ('api/delete', {'itemIds': ['two']})]
    page.get_by_text('Clear filters').click()
    expect(rows).to_have_count(4)
    kind.select_option('ssh')
    expect(rows).to_have_count(1)
    expect(rows).to_contain_text('nuada')
    kind.select_option('live')
    page.set_viewport_size(dict(width=360, height=780))
    for status, text in [('attached', 'Attached'), ('gone', 'Session gone'), ('unknown', 'Not verified')]:
        state['groups'][0]['items'][-1]['live']['state'] = status
        page.evaluate('refresh(true)')
        expect(rows).to_have_count(1)
        expect(rows).to_contain_text(text)
        assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    live = state['groups'][0]['items'][-1]['live']
    live.update(state='detached', checkedAt=now - 120_000)
    page.evaluate('refresh(true)')
    expect(rows).to_contain_text('Not verified')
    state['mac']['online'] = False
    live['checkedAt'] = now
    page.evaluate('refresh(true)')
    expect(rows).to_contain_text('Not verified')
    assert not errors, errors
    browser.close()
    print('Browser checks passed: older groups, search, hidden rows, live states, offline and mobile')
