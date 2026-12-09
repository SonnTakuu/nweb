"""Run the native Back display rule on before/after NWEB builds in WebKit.

Usage: visual-check-slot python test_vertical_back.py OLD_URL NEW_URL
OLD_URL is the pre-clip build (c31f3b6), which already handles the Back rectangle.
Before sending the rectangle we also sample the older shell's no-geometry case.
The browser shell and extra toolbar buttons are fixtures, not native evidence.
"""
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
RULE = (HERE / 'vertical-back.js').read_text()
SHELL = (HERE / '../../frontend/test/native-chrome-shell.js').read_text()
# Fixture in viewport points, close to the originally measured UIKit frame.
BACK = {'x': 394, 'y': 266.3, 'width': 48, 'height': 48}


def sample(browser, url, w, h, query, native=True, *, expect_spacing_bug=False):
    page = browser.new_page(viewport={'width': w, 'height': h}, is_mobile=True,
                            has_touch=True, service_workers='block')
    page.add_init_script(SHELL)
    page.goto(f'{url}/?demo=1&{query}#/photos/grid')
    page.locator('main .grid i[data-it]').first.click()
    page.locator('#pv .pbar #pvfav').wait_for()
    if native:
        page.wait_for_function('document.documentElement.classList.contains("natchrome")')
    contents = '''() => {
      const bar = document.querySelector('#pv .pbar');
      // Acceptance A has these extra actions; the offline demo doesn't have that library.
      const share = bar.querySelector('[data-act1="share"]');
      share.style.display = 'none';
      const count = [...bar.querySelectorAll('button')].filter(b => b.getClientRects().length).length;
      for (let i = count; i < 7; i++) {
        const b = document.createElement('button'); b.textContent = String(i); bar.append(b);
      }
    }'''
    if w == 466:
        page.evaluate(contents)
    signal = '''rect => dispatchEvent(new CustomEvent('nwebnative', {detail: {
      type: 'chrome.layout', payload: {rendered: ['back'], verticalBackRect: rect}
    }}))'''
    def geometry():
        return page.locator('#pv .pbar, #pvfav').evaluate_all('els => els.map(e => e.getBoundingClientRect().toJSON())')
    before = geometry()
    overlap = page.evaluate(RULE, BACK) if w == 466 and native else None
    if w == 466:
        page.evaluate(signal, BACK)
    after = geometry()
    res = page.evaluate(RULE)
    if w == 466:
        page.evaluate(signal, None)
        assert geometry() == before
        if native:
            page.evaluate(signal, BACK)
            assert geometry() == after
            assert page.locator('html[data-nc-back]').count() == 1
            for action in ('favorite', 'undo'):
                page.locator('#pvfav').click()
                # The offscreen info sheet gives the old viewer a scroll range.
                page.locator('#pv').evaluate('p => { p.scrollTop = 16 }')
                issues = page.evaluate(RULE, BACK)['issues']
                top = geometry()[0]['top']
                gap = top - (BACK['y'] + BACK['height'])
                if expect_spacing_bug:
                    assert [i['kind'] for i in issues] == ['vertical-back-spacing'], issues
                    assert round(gap, 2) == 0.01, gap
                else:
                    assert not issues, issues
                    assert gap >= 16 and top == after[0]['top'], gap
                print(action, f'{gap:.2f}px', [i['kind'] for i in issues])
            if not expect_spacing_bug:
                bar = page.locator('#pv .pbar')
                assert bar.evaluate('b => b.scrollHeight > b.clientHeight')
                bar.evaluate('b => { b.scrollTop = b.scrollHeight }')
                assert bar.evaluate('b => b.scrollTop > 0 && b.lastElementChild.getBoundingClientRect().bottom <= b.getBoundingClientRect().bottom')
    page.close()
    return before, after, overlap, res


if __name__ == '__main__':
    old, new = [u.rstrip('/') for u in sys.argv[1:]]
    with sync_playwright() as pw:
        browser = pw.webkit.launch()
        base, old_after, positive, old_report = sample(browser, old, 466, 678, 'ncshell=duo', expect_spacing_bug=True)
        legacy, fixed, _, result = sample(browser, new, 466, 678, 'ncshell=duo')
        assert old_after == fixed and old_report == result, (old_after, fixed, old_report, result)
        assert positive is not None and result is not None
        assert any('favorite' in issue['msg'].lower() or issue['msg'] == '收藏'
                   for issue in positive['issues']), positive
        assert result == {'rect': BACK, 'issues': []}, result
        assert base == legacy and fixed[0]['top'] >= BACK['y'] + BACK['height'] + 16, (base, legacy, fixed)
        print('Duo WebKit: before', positive['issues'], 'after', result['issues'])
        for label, w, h, query, native in (
            ('Duo web controls', 466, 678, 'ncshell=duo&natchrome=0', False),
            ('iPhone', 402, 874, 'ncshell=iphone', True),
            ('iPad viewport', 1032, 1376, 'ncshell=iphone', True),
        ):
            first = sample(browser, old, w, h, query, native)
            second = sample(browser, new, w, h, query, native)
            assert first == second and second[3] is None, (label, first, second)
            print(label, 'unchanged', second[0])
        browser.close()
